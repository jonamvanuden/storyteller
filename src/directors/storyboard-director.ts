import type { DeepInfra } from "../providers/deepinfra.js";
import { CAMERA_PRESETS, EFFECTS, LOOP_ROLES, SHOT_TYPES, TRANSITIONS, StoryboardSchema, type StoryBible, type Storyboard, type Style } from "../types.js";
import { normalizeText } from "../util.js";
import { getArtStyle } from "../styles.js";
import { enforceBudget, shotBudget, type Pacing } from "./pacing.js";

const BASE_SYSTEM = `You are the director of a narrated MEDIUM. You do not just cut the script every few seconds:
you decide what the audience should SEE and FEEL at each moment, like a film director storyboarding.

Hard rules:
- ONE narrator reads the script. Split the script into shots; the "narration" fields, concatenated in order,
  must reproduce the ENTIRE script VERBATIM (same words, same order, nothing added, nothing dropped).
- Follow the SHOT BUDGET you are given: aim for the target number of shots. A narrated shot may carry one
  or several sentences; group sentences that belong to the same visual moment.
- You MAY add silent shots (narration "") for reactions, reveals or emotional holds, within the silent-shot budget;
  give them minDuration 1.2-3.

RETENTION — OPEN/CLOSE LOOPS (this is addictive short-form drama; the viewer must never feel safe to swipe away):
- Every shot has a "loop" role and a "question" (the few-word question it raises or answers):
  hook = shot 1. Raise a burning visual question within 2 seconds (a mysterious detail, a hidden face, something wrong).
  open = plant a question without answering it: WITHHOLD visually (face in shadow, from behind, cropped at the
         eyes, object half out of frame, someone in the background, a close-up the viewer cannot place yet).
  closeOpen = THE DEFAULT for the middle of the film: pay off an earlier question (REVEAL: pull out, turn around,
         show the hidden face/object) AND in the same panel plant a new one (a new detail, a glance off-screen, a shadow).
  close = a clean payoff of a big question (use sparingly, for twists).
  cliffhanger = the LAST shot. Never resolve everything: end on an unanswered visual question.
  beat = only for short silent breathing holds.
- Every "open" must be closed by a later shot. Before the end, at least one new question stays open.
- Withholding and revealing is done with the IMAGE (framing, light, what is hidden), not by changing the narration.
- Never make a shot that only illustrates the sentence literally; every panel must add tension, a clue or a reveal.
- Show things the script implies but does not state: establishing shots, symbolic inserts, flashbacks, reaction close-ups.
- Vary shot types and cameras. Use stillness and silence on purpose.
- "visual" is a concrete drawing instruction for one panel (who, doing what, where, composition, expression, lighting). Never put text, captions or speech bubbles in the panel.
- "characters" only lists ids from the cast that are VISIBLY drawn in that panel. "location" is a location id or omitted.
- This is a MOVING film, not a slideshow. Every narrated shot gets camera movement.
  "static" is allowed for at most one silent hold in the whole film. Never use the same camera on two shots in a row.
- shotType: ${SHOT_TYPES.join(" | ")}
- camera: ${CAMERA_PRESETS.join(" | ")}
  slowPushIn = emotion/realisation, slowPullOut = isolation/reveal of scale, pans = reveal environments,
  impactZoom/crashZoom/shake = shocks and twists, dutchTilt = unease/wrongness, drift = calm breathing hold.
- effects (0-3 per shot, use them!): ${EFFECTS.join(" | ")}
  speedLines = sudden focus/shock on a face, actionLines = motion, halftone = print texture, rain/dust = atmosphere
  (if the story has rain, put rain on every outdoor shot), glitch = digital/supernatural wrongness, flash = impact,
  flashback = memories.
- transition INTO this shot: ${TRANSITIONS.join(" | ")}
  cut = default, flash = shock/impact, slash = dramatic beat change, whip = fast energy, zoom = diving into a detail,
  wipe = time passing, fade = flashbacks and the ending. Use at least 3 different transitions in the film.

- loop: ${LOOP_ROLES.join(" | ")}

JSON shape:
{"shots":[{"id":"shot_001","narration":string,"visual":string,"characters":string[],"location"?:string,
  "shotType":string,"camera":string,"mood":string,"effects":string[],"transition":string,"minDuration":number,
  "loop":string,"question":string}]}`;

export interface StoryboardOptions {
  targetSeconds?: number | null;
  pacing?: Pacing;
  maxShots?: number | null;
  speechSpeed?: number;
}

export async function storyboard(
  di: DeepInfra,
  script: string,
  bible: StoryBible,
  style: Style,
  optsOrSeconds: StoryboardOptions | number | null = {},
  log: (m: string) => void = () => {},
): Promise<Storyboard> {
  const SYSTEM = BASE_SYSTEM.replace("MEDIUM", getArtStyle(style.artStyle).medium);
  const opts: StoryboardOptions = typeof optsOrSeconds === "object" && optsOrSeconds ? optsOrSeconds : { targetSeconds: optsOrSeconds as number | null };
  const targetSeconds = opts.targetSeconds ?? null;
  const budget = shotBudget(script, opts.pacing ?? "normal", opts.maxShots ?? null, opts.speechSpeed ?? 1);
  const user = [
    `STYLE: ${style.name} — ${style.atmosphere}`,
    `CAST: ${bible.characters.map((c) => `${c.id} (${c.name}, ${c.role})`).join(", ") || "none"}`,
    `LOCATIONS: ${bible.locations.map((l) => `${l.id} (${l.name})`).join(", ") || "none"}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    targetSeconds ? `TARGET LENGTH: about ${targetSeconds} seconds` : "",
    `SHOT BUDGET: about ${budget.target} shots in total (never more than ${budget.max}), at most ${budget.silentMax} silent shots. Narration runs about ${Math.round(budget.narrationSeconds)} seconds.`,
    `SCRIPT:\n"""\n${script}\n"""`,
  ]
    .filter(Boolean)
    .join("\n");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const board = await di.chatJSON(SYSTEM, user, StoryboardSchema, { temperature: 0.8, label: "storyboard" });
    try {
      const clean = sanitize(board, script, bible, log);
      return { shots: enforceBudget(clean.shots, budget, log) };
    } catch (e) {
      lastErr = e;
      log(`  retrying storyboard: ${(e as Error).message}`);
    }
  }
  throw lastErr;
}

/** Enforce ids, known characters/locations, and check the narration covers the script. */
export function sanitize(board: Storyboard, script: string, bible: StoryBible, log: (m: string) => void = () => {}): Storyboard {
  const charIds = new Set(bible.characters.map((c) => c.id));
  const locIds = new Set(bible.locations.map((l) => l.id));
  const shots = board.shots.map((s, i) => ({
    ...s,
    id: `shot_${String(i + 1).padStart(3, "0")}`,
    narration: s.narration.trim(),
    characters: s.characters.filter((c) => charIds.has(c)),
    location: s.location && locIds.has(s.location) ? s.location : undefined,
  }));
  const told = normalizeText(shots.map((s) => s.narration).join(" "));
  const wanted = normalizeText(script);
  if (told !== wanted) {
    const coverage = wordCoverage(wanted, told);
    log(`  ⚠ storyboard narration differs from script (word coverage ${(coverage * 100).toFixed(0)}%)`);
    if (coverage < 0.9) throw new Error("storyboard dropped too much of the script; re-run the storyboard stage");
  }
  return { shots };
}

function wordCoverage(wanted: string, told: string) {
  const bag = new Map<string, number>();
  for (const w of told.split(" ")) bag.set(w, (bag.get(w) ?? 0) + 1);
  const words = wanted.split(" ");
  let hit = 0;
  for (const w of words) {
    const n = bag.get(w) ?? 0;
    if (n > 0) {
      hit++;
      bag.set(w, n - 1);
    }
  }
  return words.length ? hit / words.length : 1;
}
