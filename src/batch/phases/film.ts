import { existsSync } from "node:fs";
import path from "node:path";
import { Production, type Stage } from "../../pipeline.js";
import type { Phase, PhaseContext, Resource } from "../types.js";

/** A Production for one short, sharing the batch's GPU and vision queues. */
export function production(ctx: PhaseContext) {
  const prod = new Production(ctx.dir, ctx.cfg, ctx.fetchImpl, (m) => ctx.log(`[${ctx.item.id}] ${m}`));
  prod.shareSlots(ctx.slots);
  return prod;
}

/**
 * A phase that runs the normal film pipeline up to `to`. The film pipeline itself is not changed: the
 * batch only decides WHEN each stage runs for each short (all storyboards, then all images, …).
 */
export function filmPhase(id: string, label: string, to: Stage, output: string, resource: Resource, concurrency: number): Phase {
  return {
    id,
    label,
    resource,
    concurrency,
    done: (ctx) => existsSync(path.join(ctx.dir, output)),
    async run(ctx) {
      await production(ctx).run({ to });
    },
  };
}

/** Batch mode's extra care for the first screen: several openers, the art check keeps the best. */
export const openerPhase: Phase = {
  id: "opener",
  label: "draw 3 openers per short, keep the best",
  resource: "gpu",
  concurrency: 2,
  done: (ctx) => existsSync(path.join(ctx.dir, "shots", "shot_001.png")) || existsSync(path.join(ctx.dir, "shots", ".done")),
  async run(ctx) {
    await production(ctx).drawOpener(Number(ctx.options.candidates ?? 3));
  },
};
