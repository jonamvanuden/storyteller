import type { StorytellerConfig } from "../config.js";
import type { FetchLike, Semaphore } from "../providers/deepinfra.js";
import type { Batch, BatchItem } from "./store.js";

/**
 * What a phase uses. The runner gives every resource its own limit, so you can see (and tune) what
 * the bottleneck is: the GPU on your PC draws one image at a time, the LLM takes many calls at once.
 */
export type Resource = "llm" | "gpu" | "voice" | "music" | "cpu";

export interface PhaseContext {
  batch: Batch;
  /** The short's folder (a normal storyteller project: the studio can open it). */
  dir: string;
  item: BatchItem;
  /** Batch settings + this phase's options, ready for a Production. */
  cfg: Partial<StorytellerConfig>;
  /** Options for this phase from batch.json → phases.<id>.options. */
  options: Record<string, unknown>;
  fetchImpl?: FetchLike;
  /** One GPU queue and one vision queue for the whole batch. */
  slots: { image: Semaphore; vision: Semaphore };
  log: (m: string) => void;
}

/**
 * One step of the batch. Every phase runs over ALL picked shorts before the next phase starts, so
 * models stay loaded (all images, then all voices, then all music). A phase is done for a short when
 * `done` says so: the runner skips it, which makes a batch resumable after a crash or a stop.
 */
export interface Phase {
  id: string;
  label: string;
  resource: Resource;
  /** Shorts worked on at the same time (overridable per batch: phases.<id>.concurrency). */
  concurrency: number;
  done(ctx: PhaseContext): boolean;
  run(ctx: PhaseContext): Promise<void>;
}
