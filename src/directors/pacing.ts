import type { Shot } from "../types.js";

export type Pacing = "slow" | "normal" | "fast";

/** Average seconds on screen per shot. */
export const PACING_SECONDS: Record<Pacing, number> = { slow: 7, normal: 4.5, fast: 2.8 };

/** Kokoro reads about 2.6 words per second at speed 1. */
const WORDS_PER_SECOND = 2.6;

export function estimateNarrationSeconds(script: string, speed = 1) {
  const words = script.split(/\s+/).filter(Boolean).length;
  return words / (WORDS_PER_SECOND * (speed || 1));
}

/** storyteller-short: films are 20-60 seconds. */
export const SHORT_MIN_SECONDS = 20;
export const SHORT_MAX_SECONDS = 60;

/** How long the script will narrate at `speed`, and whether it fits a short. */
export function shortLength(script: string, speed = 1) {
  const words = script.split(/\s+/).filter(Boolean).length;
  const seconds = estimateNarrationSeconds(script, speed);
  const maxWords = Math.floor(SHORT_MAX_SECONDS * WORDS_PER_SECOND * (speed || 1));
  return { words, seconds: Math.round(seconds), maxWords, tooLong: seconds > SHORT_MAX_SECONDS, tooShort: seconds < SHORT_MIN_SECONDS };
}

/** Throws when a script cannot be a short; the message says how much to cut. */
export function assertShort(script: string, speed = 1) {
  const l = shortLength(script, speed);
  if (l.tooLong)
    throw new ScriptTooLongError(
      `script too long for a short: about ${l.seconds} s at narration speed ${speed} (${l.words} words). Shorts are ${SHORT_MIN_SECONDS}-${SHORT_MAX_SECONDS} s: cut about ${l.words - l.maxWords} words, or raise the narration speed.`,
    );
  return l;
}

export class ScriptTooLongError extends Error {}

export interface ShotBudget {
  target: number;
  max: number;
  silentMax: number;
  narrationSeconds: number;
}

export function shotBudget(script: string, pacing: Pacing, maxShots: number | null, speed = 1): ShotBudget {
  const narrationSeconds = estimateNarrationSeconds(script, speed);
  const sentences = Math.max(1, (script.match(/[.!?…]+(\s|$)/g) ?? []).length);
  let target = Math.max(3, Math.round(narrationSeconds / PACING_SECONDS[pacing]));
  // slow pacing still needs roughly one shot per two sentences to follow the story
  if (pacing === "slow") target = Math.max(target, Math.ceil(sentences / 2.5));
  let max = Math.ceil(target * 1.25) + 1;
  if (maxShots) {
    target = Math.min(target, maxShots);
    max = Math.min(max, maxShots);
  }
  const silentMax = Math.max(1, Math.round(target * (pacing === "fast" ? 0.2 : 0.15)));
  return { target, max, silentMax, narrationSeconds };
}

const KEEP: Shot["loop"][] = ["hook", "cliffhanger", "close", "closeOpen"];

/**
 * Enforces the budget after the LLM: drops the least important silent beats first, then merges
 * neighbouring narrated shots (narration concatenated in order, so the script stays verbatim).
 */
export function enforceBudget(shots: Shot[], budget: ShotBudget, log: (m: string) => void = () => {}): Shot[] {
  let out = shots.map((s) => ({ ...s }));
  const before = out.length;

  // 1. too many silent beats → drop plain "beat" ones first (never the hook / cliffhanger)
  const silent = () => out.filter((s) => !s.narration.trim());
  while (silent().length > budget.silentMax || (out.length > budget.max && silent().length > 1)) {
    const candidates = silent().filter((s) => !KEEP.includes(s.loop) && s !== out[out.length - 1]);
    const victim = candidates.find((s) => s.loop === "beat") ?? candidates[0];
    if (!victim) break;
    out = out.filter((s) => s !== victim);
  }

  // 2. still over → merge the adjacent narrated pair with the fewest words
  while (out.length > budget.max) {
    let best = -1;
    let bestWords = Infinity;
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i]!;
      const b = out[i + 1]!;
      if (!a.narration || !b.narration) continue;
      if (i === 0 || i + 1 === out.length - 1) continue; // keep hook and final shot intact
      const words = (a.narration + " " + b.narration).split(/\s+/).length;
      const penalty = (KEEP.includes(a.loop) ? 8 : 0) + (KEEP.includes(b.loop) ? 8 : 0);
      if (words + penalty < bestWords) {
        bestWords = words + penalty;
        best = i;
      }
    }
    if (best < 0) break;
    const a = out[best]!;
    const b = out[best + 1]!;
    // keep the visual that matters more for the loop chain
    const keepB = KEEP.includes(b.loop) && !KEEP.includes(a.loop);
    const base = keepB ? b : a;
    const merged: Shot = {
      ...base,
      narration: `${a.narration} ${b.narration}`.trim(),
      characters: [...new Set([...base.characters])],
      effects: [...new Set([...a.effects, ...b.effects])],
      minDuration: Math.max(a.minDuration, b.minDuration),
      loop: KEEP.includes(b.loop) ? b.loop : a.loop,
      question: [a.question, b.question].filter(Boolean).join(" / "),
    };
    out.splice(best, 2, merged);
  }

  if (out.length !== before) log(`  pacing: ${before} → ${out.length} shots (budget ${budget.target}, max ${budget.max})`);
  return out.map((s, i) => ({ ...s, id: `shot_${String(i + 1).padStart(3, "0")}` }));
}
