import { z } from "zod";
import type { DeepInfra } from "../providers/deepinfra.js";
import { CAMERA_PRESETS, EFFECTS, LOOP_ROLES, SHOT_TYPES, TRANSITIONS, StoryboardSchema, type Shot, type StoryBible, type Storyboard, type Style } from "../types.js";
import { normalizeText } from "../util.js";
import { getArtStyle } from "../styles.js";
import { enforceBudget, shotBudget, type Pacing, type ShotBudget } from "./pacing.js";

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
  hook = shot 1. It is the thumbnail and the first second: the viewer decides here whether to stay. Raise a burning
         visual question within 2 seconds. Make it the most striking image of the film: a closeup or extremeCloseup
         (never a calm establishing or wide shot), a face or eyes at peak emotion or a figure frozen mid-action, plus
         something visibly wrong or hidden (a half-hidden face, a shadow, an object out of place). The film opens hard on
         this panel: no fade, no title screen before it. Prefer opening on the most intense moment of the story itself.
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
  /** Above this many planned shots the storyboard is directed in two passes (outline, then per section). */
  longFormShots?: number;
  /** Rough words per section in the two-pass storyboard. */
  sectionWords?: number;
}

/** About 3 minutes of narration at normal pacing; one storyboard call handles this reliably. */
export const LONG_FORM_SHOTS = 40;
/** About 2 minutes of narration per section: small enough output for one call, big enough to be a real sequence. */
export const SECTION_WORDS = 300;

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
  const sections = splitSections(script, opts.sectionWords ?? SECTION_WORDS);
  if (budget.target > (opts.longFormShots ?? LONG_FORM_SHOTS) && sections.length > 1) {
    return longFormStoryboard(di, script, sections, bible, style, budget, SYSTEM, targetSeconds, log);
  }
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

// ─── Long form: plan the whole film first, then storyboard it section by section ───────────────

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * Splits a script into sections of roughly `targetWords` words, only ever at sentence ends and preferring
 * paragraph breaks. The sections, joined in order, are the script word for word.
 */
export function splitSections(script: string, targetWords = SECTION_WORDS): string[] {
  const units: { text: string; paragraphEnd: boolean }[] = [];
  for (const para of script.split(/\n\s*\n/)) {
    const sentences = para.trim().split(/(?<=[.!?…]["'”’)\]]*)\s+/).filter(Boolean);
    sentences.forEach((text, i) => units.push({ text: text.replace(/\s+/g, " "), paragraphEnd: i === sentences.length - 1 }));
  }
  const sections: string[] = [];
  let current: string[] = [];
  let words = 0;
  for (const u of units) {
    current.push(u.text);
    words += wordCount(u.text);
    if (words >= targetWords && (u.paragraphEnd || words >= targetWords * 1.4)) {
      sections.push(current.join(" "));
      current = [];
      words = 0;
    }
  }
  if (current.length) {
    // a tiny tail is not a sequence of its own
    if (sections.length && words < targetWords * 0.4) sections[sections.length - 1] += " " + current.join(" ");
    else sections.push(current.join(" "));
  }
  return sections;
}

const OutlineSchema = z.object({
  sections: z
    .array(
      z.object({
        beat: z.string().catch("").default(""),
        mood: z.string().catch("").default(""),
        shots: z.number().catch(0).default(0),
        plant: z.array(z.string()).catch([]).default([]),
        payoff: z.array(z.string()).catch([]).default([]),
      }),
    )
    .min(1),
});
export type Outline = z.infer<typeof OutlineSchema>;

const OUTLINE_SYSTEM = `You are the director of a long narrated MEDIUM, planning it in sequences before anyone storyboards a single shot.
The script is already split into numbered SECTIONS. For EVERY section, in order, decide:
- "beat": what this sequence does for the story (one sentence),
- "mood": its emotional tone,
- "shots": how many shots it deserves (the totals must add up to the SHOT BUDGET; give big moments more shots),
- "plant": the visual questions this sequence opens and leaves unanswered (a hidden face, a clue, a threat),
- "payoff": earlier questions this sequence answers (use the exact wording you used when planting them).
Retention structure across the whole film: section 1 opens with a hook; every section ends on an open question so the
viewer never feels safe to leave; every planted question is paid off later; the last section ends on a cliffhanger
with at least one question still open.

JSON shape:
{"sections":[{"beat":string,"mood":string,"shots":number,"plant":string[],"payoff":string[]}]}`;

const SECTION_RULES = `
LONG FORM — you are storyboarding ONE SECTION of a longer film, following the director's FILM PLAN.
- The "narration" fields of YOUR shots must reproduce THIS SECTION's text VERBATIM, not the whole script.
- Continue seamlessly from the PREVIOUS SHOTS: do not repeat their camera on your first shot, do not re-establish what was just shown.
- Plant and pay off exactly the questions the plan gives this section.
- "hook" only on the very first shot of the film. "cliffhanger" only on the very last shot of the film.
  Every other section ends on an "open" or "closeOpen" shot that leaves a question hanging.`;

/** Shots per section: the plan's numbers scaled to the budget, falling back to word share. */
export function allocateShots(sections: string[], outline: Outline | null, total: number): number[] {
  const words = sections.map(wordCount);
  const allWords = words.reduce((a, b) => a + b, 0) || 1;
  const planned = outline && outline.sections.length === sections.length ? outline.sections.map((s) => Math.max(0, s.shots)) : null;
  const plannedSum = planned?.reduce((a, b) => a + b, 0) ?? 0;
  const raw = sections.map((_, i) => (planned && plannedSum > 0 ? (planned[i]! / plannedSum) * total : (words[i]! / allWords) * total));
  const out = raw.map((r) => Math.max(2, Math.round(r)));
  // nudge rounding so the sum matches the budget
  let diff = total - out.reduce((a, b) => a + b, 0);
  for (let i = 0; diff !== 0 && i < out.length * 4; i++) {
    const k = i % out.length;
    if (diff > 0) {
      out[k]!++;
      diff--;
    } else if (out[k]! > 2) {
      out[k]!--;
      diff++;
    }
  }
  return out;
}

/** Keeps the loop chain valid across section seams. */
export function fixSectionLoops(shots: Shot[], index: number, count: number): Shot[] {
  const first = index === 0;
  const last = index === count - 1;
  return shots.map((s, i) => {
    let loop = s.loop;
    if (loop === "hook" && !(first && i === 0)) loop = "open";
    if (loop === "cliffhanger" && !(last && i === shots.length - 1)) loop = "closeOpen";
    if (first && i === 0) loop = "hook";
    if (last && i === shots.length - 1) loop = "cliffhanger";
    return loop === s.loop ? s : { ...s, loop };
  });
}

async function longFormStoryboard(
  di: DeepInfra,
  script: string,
  sections: string[],
  bible: StoryBible,
  style: Style,
  budget: ShotBudget,
  system: string,
  targetSeconds: number | null,
  log: (m: string) => void,
): Promise<Storyboard> {
  const medium = getArtStyle(style.artStyle).medium;
  log(`  long script: two-pass storyboard, ${sections.length} sections, ~${budget.target} shots`);
  const context = [
    `STYLE: ${style.name} — ${style.atmosphere}`,
    `STORY: ${bible.title} — ${bible.logline}`,
    `CAST: ${bible.characters.map((c) => `${c.id} (${c.name}, ${c.role})`).join(", ") || "none"}`,
    `LOCATIONS: ${bible.locations.map((l) => `${l.id} (${l.name})`).join(", ") || "none"}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    targetSeconds ? `TARGET LENGTH: about ${targetSeconds} seconds` : "",
  ];
  const numbered = sections.map((s, i) => `SECTION ${i + 1}:\n"""\n${s}\n"""`).join("\n\n");

  // Pass 1: the film plan
  let outline: Outline | null = null;
  try {
    outline = await di.chatJSON(
      OUTLINE_SYSTEM.replace("MEDIUM", medium),
      [...context, `SHOT BUDGET: about ${budget.target} shots in total across ${sections.length} sections.`, numbered].filter(Boolean).join("\n"),
      OutlineSchema,
      { temperature: 0.7, label: "storyboard plan" },
    );
    if (outline.sections.length !== sections.length) {
      log(`  ⚠ plan has ${outline.sections.length} sections, expected ${sections.length}; using word-based shot counts`);
    }
  } catch (e) {
    log(`  ⚠ film plan failed (${(e as Error).message}); storyboarding sections without it`);
    outline = null;
  }
  const plan = (i: number) => outline?.sections[i];
  const alloc = allocateShots(sections, outline, budget.target);
  const planText = sections
    .map((_, i) => {
      const p = plan(i);
      return `${i + 1}. ${alloc[i]} shots${p ? ` — ${p.beat} (${p.mood})${p.plant.length ? ` | plants: ${p.plant.join("; ")}` : ""}${p.payoff.length ? ` | pays off: ${p.payoff.join("; ")}` : ""}` : ""}`;
    })
    .join("\n");

  // Pass 2: each section in order, carrying the tail of the previous one
  const all: Shot[] = [];
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]!;
    const silent = Math.max(0, Math.round((budget.silentMax * alloc[i]!) / budget.target));
    const prev = all.slice(-3).map((s) => `- [${s.loop}] ${s.camera}, ${s.shotType}: ${s.visual}${s.narration ? ` — "${s.narration}"` : " (silent)"}`);
    const p = plan(i);
    const user = [
      ...context,
      `FILM PLAN:\n${planText}`,
      `YOU ARE STORYBOARDING SECTION ${i + 1} OF ${sections.length}.${i === 0 ? " It opens the film." : ""}${i === sections.length - 1 ? " It ends the film." : ""}`,
      p ? `THIS SECTION: ${p.beat} (${p.mood}). Plant: ${p.plant.join("; ") || "-"}. Pay off: ${p.payoff.join("; ") || "-"}.` : "",
      `SHOT BUDGET FOR THIS SECTION: about ${alloc[i]} shots, at most ${silent} silent shots.`,
      prev.length ? `PREVIOUS SHOTS (end of section ${i}):\n${prev.join("\n")}` : "",
      `FULL SCRIPT (for context only):\n"""\n${script}\n"""`,
      `THIS SECTION'S TEXT (storyboard exactly this):\n"""\n${section}\n"""`,
    ]
      .filter(Boolean)
      .join("\n");

    let lastErr: unknown;
    let shots: Shot[] | null = null;
    for (let attempt = 0; attempt < 2 && !shots; attempt++) {
      const board = await di.chatJSON(system + SECTION_RULES, user, StoryboardSchema, { temperature: 0.8, label: `storyboard ${i + 1}/${sections.length}` });
      try {
        shots = sanitize(board, section, bible, log).shots;
      } catch (e) {
        lastErr = e;
        log(`  retrying storyboard section ${i + 1}: ${(e as Error).message}`);
      }
    }
    if (!shots) throw lastErr;
    all.push(...fixSectionLoops(shots, i, sections.length));
    log(`  section ${i + 1}/${sections.length}: ${shots.length} shots`);
  }

  const clean = sanitize({ shots: all }, script, bible, log);
  return { shots: enforceBudget(clean.shots, budget, log) };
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
