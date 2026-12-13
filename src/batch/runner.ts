import { promises as fs } from "node:fs";
import path from "node:path";
import { loadConfig, type StorytellerConfig } from "../config.js";
import { DeepInfra, Semaphore, StoppedError, type FetchLike } from "../providers/deepinfra.js";
import { brainstormIdeas } from "./phases/ideas.js";
import { defaultPhases } from "./phases/index.js";
import type { Batch, BatchItem, BatchStore } from "./store.js";
import type { Phase, PhaseContext } from "./types.js";

export interface RunnerOptions {
  fetchImpl?: FetchLike;
  /** Base config (API keys, folders); the batch's own settings go on top. */
  baseConfig?: Partial<StorytellerConfig>;
  phases?: Phase[];
  log?: (m: string) => void;
  /** Called whenever batch.json changed (studio refresh). */
  onChange?: (b: Batch) => void;
}

/** Progress of one phase over the batch. */
export interface PhaseProgress {
  id: string;
  label: string;
  done: number;
  failed: number;
  running: number;
  total: number;
}

/**
 * Runs a batch phase by phase: phase 1 for every short, then phase 2 for every short, … A short that
 * fails a phase is reported and left out of the later phases; the other shorts carry on. Everything
 * finished stays on disk, so running the batch again continues where it stopped.
 */
export class BatchRunner {
  private stopped = false;
  private log: (m: string) => void;
  readonly phases: Phase[];
  private slots: { image: Semaphore; vision: Semaphore };
  private current: Phase | null = null;

  constructor(
    private store: BatchStore,
    private batchId: string,
    private opts: RunnerOptions = {},
  ) {
    this.log = opts.log ?? ((m) => console.log(m));
    this.phases = opts.phases ?? defaultPhases();
    const cfg = loadConfig({ ...opts.baseConfig });
    // one GPU queue for the whole batch: several shorts in flight still send one image at a time
    this.slots = { image: new Semaphore(Math.max(1, cfg.imageConcurrency || 1)), vision: new Semaphore(Math.max(1, cfg.visionConcurrency || 4)) };
  }

  stop() {
    this.stopped = true;
    this.log("■ stopping: the shorts in flight finish their current step, nothing new starts");
  }

  get phase() {
    return this.current?.id ?? null;
  }

  private cfgFor(b: Batch): Partial<StorytellerConfig> {
    return { ...this.opts.baseConfig, ...b.settings };
  }

  /** Phase 1: brainstorm the ideas (replaces any unpicked ones). */
  async brainstorm(): Promise<Batch> {
    const b = await this.store.get(this.batchId);
    const di = new DeepInfra(loadConfig(this.cfgFor(b)), this.opts.fetchImpl);
    this.log(`💡 brainstorming ${b.ideaCount} hooks…`);
    const ideas = await brainstormIdeas(di, { count: b.ideaCount }, this.log);
    const fresh = await this.store.get(this.batchId);
    // ideas you already picked stay; the new ones are numbered after them
    const kept = fresh.ideas.filter((i) => i.picked);
    const n = kept.reduce((m, i) => Math.max(m, Number(i.id.slice(1)) || 0), 0);
    fresh.ideas = [...kept, ...ideas.map((i, k) => ({ ...i, id: `i${String(n + k + 1).padStart(3, "0")}` }))];
    await this.store.save(fresh);
    this.opts.onChange?.(fresh);
    this.log(`💡 ${ideas.length} ideas ready: tick the ones you like`);
    return fresh;
  }

  async progress(): Promise<PhaseProgress[]> {
    const b = await this.store.get(this.batchId);
    return this.phases.map((ph) => {
      const recs = b.items.map((i) => i.phases[ph.id]);
      return {
        id: ph.id,
        label: ph.label,
        done: recs.filter((r) => r?.status === "done").length,
        failed: recs.filter((r) => r?.status === "failed").length,
        running: recs.filter((r) => r?.status === "running").length,
        total: b.items.length,
      };
    });
  }

  /** Phases 2…: run every picked short through every phase. */
  async run(): Promise<Batch> {
    let b = await this.store.get(this.batchId);
    if (!b.items.length) throw new Error("no ideas picked yet");
    b.state = "running";
    await this.save(b);
    const t0 = Date.now();
    this.log(`🎬 batch "${b.name}": ${b.items.length} shorts, phases ${this.phases.filter((p) => !b.phases[p.id]?.skip).map((p) => p.id).join(" → ")}`);
    try {
      for (const phase of this.phases) {
        const set = b.phases[phase.id] ?? {};
        if (set.skip) continue;
        if (this.stopped) break;
        this.current = phase;
        await this.runPhase(phase, set.concurrency ?? phase.concurrency, set.options ?? {});
        b = await this.store.get(this.batchId);
      }
    } finally {
      this.current = null;
      b = await this.store.get(this.batchId);
      const finished = b.items.filter((i) => i.phases.render?.status === "done").length;
      b.state = this.stopped ? "stopped" : "done";
      await this.save(b);
      this.log(`${this.stopped ? "■ stopped" : "✓ batch done"}: ${finished}/${b.items.length} shorts rendered in ${fmt(Date.now() - t0)}`);
    }
    return b;
  }

  private async runPhase(phase: Phase, concurrency: number, options: Record<string, unknown>) {
    const b = await this.store.get(this.batchId);
    // a short that failed an earlier phase sits the rest out
    const failedBefore = (i: BatchItem) => this.phases.slice(0, this.phases.indexOf(phase)).some((p) => i.phases[p.id]?.status === "failed");
    const todo = b.items.filter((i) => !failedBefore(i));
    const t0 = Date.now();
    this.log(`▶ ${phase.id}: ${phase.label} · ${todo.length} shorts · ${concurrency} at a time (${phase.resource})`);
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < todo.length && !this.stopped) {
        const item = todo[next++]!;
        const ctx: PhaseContext = {
          batch: b,
          dir: this.store.shortDir(b, item),
          item,
          cfg: this.cfgFor(b),
          options,
          fetchImpl: this.opts.fetchImpl,
          slots: this.slots,
          log: this.log,
        };
        if (phase.done(ctx)) {
          if (item.phases[phase.id]?.status !== "done") await this.mark(item.id, phase.id, { status: "done", at: new Date().toISOString() });
          done++;
          continue;
        }
        const ts = Date.now();
        await this.mark(item.id, phase.id, { status: "running", at: new Date().toISOString() });
        try {
          await phase.run(ctx);
          if (!phase.done(ctx)) throw new Error(`${phase.id} finished without its output`);
          await this.mark(item.id, phase.id, { status: "done", at: new Date().toISOString(), ms: Date.now() - ts });
          done++;
          this.log(`  ✓ ${phase.id} ${item.id} (${done}/${todo.length}) in ${fmt(Date.now() - ts)}`);
        } catch (e) {
          if (e instanceof StoppedError || this.stopped) {
            await this.mark(item.id, phase.id, null);
            return;
          }
          const error = (e as Error).message.slice(0, 300);
          await this.mark(item.id, phase.id, { status: "failed", at: new Date().toISOString(), ms: Date.now() - ts, error });
          this.log(`  ✗ ${phase.id} ${item.id}: ${error} (this short sits out the rest; the others carry on)`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, todo.length)) }, worker));
    this.log(`✓ ${phase.id}: ${done}/${todo.length} in ${fmt(Date.now() - t0)}`);
  }

  // batch.json is written by one runner; a queue keeps the updates in order
  private writes: Promise<unknown> = Promise.resolve();
  private mark(itemId: string, phaseId: string, rec: Batch["items"][number]["phases"][string] | null) {
    const job = this.writes.then(async () => {
      const b = await this.store.get(this.batchId);
      const item = b.items.find((i) => i.id === itemId);
      if (!item) return;
      if (rec) item.phases[phaseId] = rec;
      else delete item.phases[phaseId];
      await this.save(b);
    });
    this.writes = job.catch(() => {});
    return job;
  }

  private async save(b: Batch) {
    await this.store.save(b);
    this.opts.onChange?.(b);
  }
}

export const batchLogFile = (store: BatchStore, id: string) => path.join(store.folder(id), "batch.log");
export async function appendLog(file: string, line: string) {
  await fs.appendFile(file, line + "\n").catch(() => {});
}

function fmt(ms: number) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
