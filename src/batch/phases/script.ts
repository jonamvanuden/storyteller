import { z } from "zod";
import { existsSync } from "node:fs";
import path from "node:path";
import { DeepInfra } from "../../providers/deepinfra.js";
import { loadConfig } from "../../config.js";
import { Project } from "../../project.js";
import { SHORT_MAX_SECONDS, SHORT_MIN_SECONDS, shortLength } from "../../directors/pacing.js";
import type { Idea } from "../store.js";
import type { Phase } from "../types.js";

const SYSTEM = `You write the narration of an illustrated story Short (YouTube Shorts / TikTok), told by one narrator.

- Line 1 is the HOOK, word for word as given. It is also the text on the first image.
- Then open loops: every line raises or sharpens a question before closing the last one.
  Short, punchy sentences, one idea per line, present-tense urgency where it fits.
- Pay the hook off with the premise's twist in the last 2-3 lines. The very last line lands hard
  (a reveal, or one chilling new question that makes people rewatch).
- At most 3 characters and 2 places. Concrete details (times, objects, names) beat adjectives.
- Plain narration only: no headings, no stage directions, no emojis, no hashtags. Dialogue in quotes is fine.
- LENGTH: {MIN}-{MAX} words. This is a hard limit.

JSON shape: {"script":string}`;

const Schema = z.object({ script: z.string().min(20) });

export interface ScriptOptions {
  speed: number;
  /** Target length in seconds (default 40). */
  seconds?: number;
  attempts?: number;
}

/** Idea → narration that fits 20-60 s at the batch's narration speed; retries with the length as feedback. */
export async function writeScript(di: DeepInfra, idea: Idea, opts: ScriptOptions): Promise<string> {
  const target = Math.min(SHORT_MAX_SECONDS - 5, Math.max(SHORT_MIN_SECONDS + 5, opts.seconds ?? 40));
  const wps = 2.6 * opts.speed;
  const min = Math.round(SHORT_MIN_SECONDS * wps * 1.05);
  const max = Math.min(Math.round(target * wps * 1.15), Math.floor(SHORT_MAX_SECONDS * wps * 0.95));
  const system = SYSTEM.replace("{MIN}", String(min)).replace("{MAX}", String(max));
  let feedback = "";
  let last = "";
  for (let i = 0; i < (opts.attempts ?? 3); i++) {
    const { script } = await di.chatJSON(system, `GENRE: ${idea.genre}\nHOOK (line 1, word for word): ${idea.hook}\nPREMISE: ${idea.premise}${feedback}`, Schema, { temperature: 0.8, label: `script ${idea.id}` });
    last = script.trim();
    const len = shortLength(last, opts.speed);
    if (len.seconds <= SHORT_MAX_SECONDS && !len.tooShort) return last;
    feedback = `\n\nYOUR LAST DRAFT had ${len.words} words (≈${len.seconds} s). It must be ${min}-${max} words. Rewrite it to fit.`;
  }
  const len = shortLength(last, opts.speed);
  if (len.seconds > SHORT_MAX_SECONDS) throw new Error(`script stays too long (${len.words} words ≈ ${len.seconds} s) after ${opts.attempts ?? 3} tries`);
  return last; // a bit short is fine
}

/** Phase 2: write each picked idea as a script and create its project folder. */
export const scriptPhase: Phase = {
  id: "script",
  label: "write the scripts",
  resource: "llm",
  concurrency: 8,
  done: (ctx) => existsSync(path.join(ctx.dir, "script.txt")),
  async run(ctx) {
    const idea = ctx.batch.ideas.find((i) => i.id === ctx.item.ideaId);
    if (!idea) throw new Error(`idea ${ctx.item.ideaId} is gone`);
    const di = new DeepInfra(loadConfig(ctx.cfg), ctx.fetchImpl);
    const script = await writeScript(di, idea, { speed: Number(ctx.cfg.speechSpeed ?? 1), seconds: Number(ctx.options.seconds ?? 40) });
    const p = await Project.create(ctx.dir, script);
    await p.writeJson("settings.json", ctx.batch.settings);
    await p.writeJson("meta.json", { workingTitle: idea.hook.slice(0, 120), batch: ctx.batch.id });
    await p.writeJson("idea.json", idea);
    const len = shortLength(script, Number(ctx.cfg.speechSpeed ?? 1));
    ctx.log(`📝 ${ctx.item.id}: ${len.words} words ≈ ${len.seconds} s · "${idea.hook}"`);
  },
};
