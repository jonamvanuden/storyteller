import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import type { StorytellerConfig } from "../config.js";

export interface Idea {
  id: string;
  genre: string;
  /** The first line the viewer hears and reads: a question, a statement or a story beginning. */
  hook: string;
  /** What happens and the twist, one or two sentences (for the script writer). */
  premise: string;
  picked: boolean;
}

export type PhaseStatus = "running" | "done" | "failed";
export interface PhaseRecord {
  status: PhaseStatus;
  at: string;
  ms?: number;
  error?: string;
}

/** A short in the batch: one picked idea and its project folder. */
export interface BatchItem {
  id: string;
  ideaId: string;
  /** Project folder name inside the batch folder (shorts/<id>). */
  folder: string;
  phases: Record<string, PhaseRecord>;
}

export interface PhaseSettings {
  /** Leave this phase out of the batch. */
  skip?: boolean;
  concurrency?: number;
  /** Phase-specific knobs (e.g. opener.candidates). */
  options?: Record<string, unknown>;
}

export interface Batch {
  id: string;
  name: string;
  createdAt: string;
  /** Film settings every short gets (style preset, narration speed, image server…). */
  settings: Partial<StorytellerConfig>;
  /** How many ideas to brainstorm. */
  ideaCount: number;
  ideas: Idea[];
  items: BatchItem[];
  phases: Record<string, PhaseSettings>;
  state: "ideas" | "ready" | "running" | "stopped" | "done";
}

/** batches/<id>/batch.json + batches/<id>/shorts/<short>/ (normal project folders). */
export class BatchStore {
  constructor(readonly dir: string) {}

  folder(id: string) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`bad batch id: ${id}`);
    return path.join(this.dir, id);
  }
  shortDir(batch: Batch, item: BatchItem) {
    return path.join(this.folder(batch.id), "shorts", item.folder);
  }

  async list(): Promise<Batch[]> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const out: Batch[] = [];
    for (const n of names) if (existsSync(path.join(this.dir, n, "batch.json"))) out.push(await this.get(n));
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<Batch> {
    const f = path.join(this.folder(id), "batch.json");
    if (!existsSync(f)) throw new Error(`no such batch: ${id}`);
    return JSON.parse(await fs.readFile(f, "utf8")) as Batch;
  }

  /** Written whole and renamed into place, so a crash never leaves half a batch.json. */
  async save(b: Batch) {
    const dir = this.folder(b.id);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `batch.json.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(b, null, 2));
    await fs.rename(tmp, path.join(dir, "batch.json"));
  }

  async create(name: string, settings: Partial<StorytellerConfig>, ideaCount = 100): Promise<Batch> {
    const base = slug(name) || "batch";
    let id = base;
    for (let i = 2; existsSync(path.join(this.dir, id)); i++) id = `${base}-${i}`;
    const b: Batch = { id, name: name.trim() || id, createdAt: new Date().toISOString(), settings, ideaCount, ideas: [], items: [], phases: {}, state: "ideas" };
    await this.save(b);
    return b;
  }

  /** Your ticks: the picked ideas become shorts (one project folder each). */
  async pick(id: string, ideaIds: string[]): Promise<Batch> {
    const b = await this.get(id);
    if (b.state === "running") throw new Error("the batch is running: stop it before changing the picks");
    const set = new Set(ideaIds);
    for (const idea of b.ideas) idea.picked = set.has(idea.id);
    const have = new Set(b.items.map((i) => i.ideaId));
    for (const idea of b.ideas) {
      if (!idea.picked || have.has(idea.id)) continue;
      const folder = `${idea.id}-${slug(idea.hook).slice(0, 40)}`.replace(/-+$/, "");
      b.items.push({ id: idea.id, ideaId: idea.id, folder, phases: {} });
    }
    // unpicked ideas that have not started yet are dropped; started shorts stay
    b.items = b.items.filter((i) => set.has(i.ideaId) || Object.keys(i.phases).length > 0);
    b.state = b.items.length ? "ready" : "ideas";
    await this.save(b);
    return b;
  }

  async remove(id: string) {
    await fs.rm(this.folder(id), { recursive: true, force: true });
  }
}

export function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}
