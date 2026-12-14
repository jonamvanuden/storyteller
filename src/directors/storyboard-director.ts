import { z } from "zod";
import { StoppedError, type DeepInfra } from "../providers/deepinfra.js";
import { CAMERA_PRESETS, EFFECTS, LOOP_ROLES, SHOT_TYPES, TRANSITIONS, ShotSchema, StoryboardSchema, type Shot, type StoryBible, type Storyboard, type Style } from "../types.js";
import { pool } from "../util.js";
import { getArtStyle } from "../styles.js";
import { enforceBudget, shotBudget, type Pacing, type ShotBudget } from "./pacing.js";

export const BASE_SYSTEM = `You are the director of a narrated MEDIUM. You do not just cut the script every few seconds:
you decide what the audience should SEE and FEEL at each moment, like a film director storyboarding.

Hard rules:
- ONE narrator reads the script. Assign the provided immutable SENTENCE IDs to shots using "sentenceIds".
  Every ID must appear EXACTLY once, in the supplied order, including repeated identical sentences with different IDs.
  Group adjacent IDs if they belong to the same visual moment. NEVER copy, paraphrase or return narration text.
  The program inserts the original text. The first shot of the film must include the first ID.
- Follow the SHOT BUDGET you are given: aim for the target number of shots. A narrated shot may carry one
  or several sentences; group sentences that belong to the same visual moment.
- You MAY add silent shots (sentenceIds []) for reactions, reveals or emotional holds, within the silent-shot budget;
  give them minDuration 1.2-3.

RETENTION — OPEN/CLOSE LOOPS (this is addictive short-form drama; the viewer must never feel safe to swipe away):
- Every shot has a "loop" role and a "question" (the few-word question it raises or answers):
  hook = shot 1, THE MOST IMPORTANT SHOT. It is the thumbnail and the first second: the viewer decides here whether to
         stay. In ONE image it must (a) show the story's PREMISE, what this story is about, and (b) pose ONE burning
         question. Show the distinctive conflict or extraordinary claim as visible evidence, not merely its setting.
         Generic rooms, devices, timestamps, shadows or scared faces alone are not evidence. Make the specific
         premise identifiable without captions: e.g. an AI communicating with a visibly deceased person, not a laptop
         in an empty office. For realistic stories show the striking contradiction or stakes, not invented supernatural events.
         Aim for an arresting focal point, expressive emotion, and a composition readable on a phone.
         Keep the TOP of the frame calm and dark for the actual first narration sentence. No empty title screen.
         "hookText" is optional question metadata only; it is not shown as a separate overlay.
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
- "visual" is a concrete drawing instruction for one panel (who, doing what, where, composition, lighting). Never put text, captions or speech bubbles in the panel.

DYNAMIC STAGING (the #1 failure is a character standing in the middle, facing the camera, with a neutral face, shot after shot):
- Every shot with a character gets "angle" and "acting".
  angle  = where the camera is AND which way each character faces: low angle, high angle, from behind, over the shoulder,
           profile, three-quarter back view, from below a desk, through a doorway or a gap, reflected in a screen or glass.
  acting = the body doing something mid-motion: pose, hands, gesture, and ONE specific strong expression
           (e.g. "recoils from the screen, hand over mouth, eyes wide in horror", "slumps against the rack, head in hands",
           "jabs a finger at the monitor, shouting, veins on the neck"). Never "looking", "standing", "neutral", "thoughtful".
- A character looks straight into the camera in AT MOST one shot besides the hook. In all other shots they look at
  something in the scene: a screen, another person, an object, off-frame.
- Never repeat the same angle or the same framing of the same character in two shots in a row. Over the film use at
  least 5 different angles, and put the character off-centre (rule of thirds) in most shots.
- Give depth: a foreground element (a shoulder, cables, a cup, a hand, glass) in front of the subject in several shots.
- Emotions escalate with the story: the expression and body language in the middle and end must be bigger than at the start.
- Readable text cannot be drawn: never ask for exact words, numbers or quotes on screens, papers or signs. Screens show
  glowing abstract glyphs, scrolling noise, red warning shapes; let the narration carry the words. Never split screens:
  one camera, one moment per shot.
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
{"shots":[{"id":"shot_001","sentenceIds":string[],"visual":string,"angle":string,"acting":string,"characters":string[],"location"?:string,
  "shotType":string,"camera":string,"mood":string,"effects":string[],"transition":string,"minDuration":number,
  "loop":string,"question":string,"hookText"?:string}]}   (hookText only on shot 1)`;

/** The model never owns the narration. Long non-opening sentences can be split at a natural clause. */
export function narrationUnits(script: string): { id: string; text: string }[] {
  const sentences = script.trim().split(/(?<=[.!?…]["'”’)\]]*)\s+/).filter(Boolean);
  const parts = sentences.flatMap((sentence, i) => {
    const text = sentence.replace(/\s+/g, " ").trim();
    if (i === 0 || text.split(" ").length < 12) return [text];
    const split = text.match(/^(.+?)\s+(where|while|because|although|but)\s+(.+)$/i);
    if (!split || split[1]!.split(" ").length < 5 || split[3]!.split(" ").length < 5) return [text];
    return [split[1]!, split[2]! + " " + split[3]!];
  });
  return parts.map((text, i) => ({ id: "S" + String(i + 1).padStart(3, "0"), text }));
}

const DirectedShotSchema = ShotSchema.omit({ narration: true }).extend({ sentenceIds: z.array(z.string()) });
export const DirectedBoardSchema = z.object({ shots: z.array(DirectedShotSchema).min(1) });
type DirectedBoard = z.infer<typeof DirectedBoardSchema>;
const canonical = (s: string) => s.trim().replace(/\s+/g, " ");

export function numberedNarration(text: string): string {
  return narrationUnits(text).map((u) => u.id + ": " + JSON.stringify(u.text)).join("\n");
}

/** Reject missing, extra, duplicate or reordered IDs before any narration can be saved. */
export function hydrateNarration(board: DirectedBoard, script: string): Storyboard {
  const units = narrationUnits(script);
  const actual = board.shots.flatMap((s) => s.sentenceIds);
  const expected = units.map((u) => u.id);
  const mismatch = expected.findIndex((id, i) => actual[i] !== id);
  if (actual.length !== expected.length || mismatch !== -1) {
    const missing = expected.filter((id) => !actual.includes(id));
    const extra = actual.filter((id) => !expected.includes(id));
    throw new Error("Invalid sentence IDs: expected " + expected.length + ", received " + actual.length +
      "; missing: " + (missing.join(", ") || "none") + "; unknown: " + (extra.join(", ") || "none") +
      "; first mismatch: " + (mismatch < 0 ? "none" : expected[mismatch] + " vs " + (actual[mismatch] ?? "missing")));
  }
  if (units.length && !board.shots[0]!.sentenceIds.length) throw new Error("Invalid sentence IDs: first shot must start with narration");
  const source = new Map(units.map((u) => [u.id, u.text]));
  const shots = board.shots.map(({ sentenceIds, ...shot }) => ({ ...shot, narration: sentenceIds.map((id) => source.get(id)!).join(" ") }));
  assertNarration(shots, script);
  return { shots };
}

export function assertNarration(shots: Shot[], script: string): void {
  if (canonical(shots.map((s) => s.narration).join(" ")) !== canonical(script))
    throw new Error("Storyboard narration dropped, reordered or changed original text");
}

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
/**
 * About 1 minute of narration per section (~15 shots). Bigger sections (30+ shots, 5,000 output tokens) took DeepSeek
 * 2-3 minutes each and more often dropped part of the text.
 */
export const SECTION_WORDS = 160;
/** Sections directed at the same time. */
export const SECTION_CONCURRENCY = 4;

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
  ].filter(Boolean);

  const directed = await directSection(di, SYSTEM, user, script, budget.target, budget.silentMax, bible, "storyboard", log);
  const result = enforceBudget(sanitize({ shots: fixSectionLoops(directed, 0, 1) }, script, bible, log).shots, budget, log);
  assertNarration(result, script);
  return { shots: result };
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
  assertNarration(shots, script);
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
- Assign only the local sentence IDs supplied for THIS SECTION, not IDs or text from other sections.
- Continue seamlessly from the previous section (its last lines are given): do not re-establish what was just shown.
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
    else if (last && i === shots.length - 1) loop = "cliffhanger";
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
    if (e instanceof StoppedError) throw e;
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

  // Pass 2: the sections, several at a time. Each knows the plan and how the previous section ends and the next one
  // begins; loops and camera seams are fixed up afterwards.
  const lastLines = (t: string) => t.split(/(?<=[.!?…]["'”’)\]]*)\s+/).slice(-2).join(" ");
  const firstLines = (t: string) => t.split(/(?<=[.!?…]["'”’)\]]*)\s+/).slice(0, 2).join(" ");
  const parts = await pool(sections.map((_, i) => i), SECTION_CONCURRENCY, async (i) => {
    const section = sections[i]!;
    const silent = Math.max(0, Math.round((budget.silentMax * alloc[i]!) / budget.target));
    const p = plan(i);
    const base = [
      ...context,
      `FILM PLAN:\n${planText}`,
      `YOU ARE STORYBOARDING SECTION ${i + 1} OF ${sections.length}.${i === 0 ? " It opens the film." : ""}${i === sections.length - 1 ? " It ends the film." : ""}`,
      p ? `THIS SECTION: ${p.beat} (${p.mood}). Plant: ${p.plant.join("; ") || "-"}. Pay off: ${p.payoff.join("; ") || "-"}.` : "",
      i > 0 ? `PREVIOUS SECTION ENDS WITH: "${lastLines(sections[i - 1]!)}"` : "",
      i < sections.length - 1 ? `NEXT SECTION BEGINS WITH: "${firstLines(sections[i + 1]!)}"` : "",
      `FULL SCRIPT (for context only):\n"""\n${script}\n"""`,
    ];
    const label = `storyboard ${i + 1}/${sections.length}`;
    const shots = await directSection(di, system + SECTION_RULES, base, section, alloc[i]!, silent, bible, label, log);
    log(`  section ${i + 1}/${sections.length}: ${shots.length} shots`);
    return fixSectionLoops(shots, i, sections.length);
  });
  const all = fixCameraSeams(parts);

  const clean = sanitize({ shots: all }, script, bible, log);
  const result = enforceBudget(clean.shots, budget, log);
  assertNarration(result, script);
  return { shots: result };
}

/** Never the same camera on two shots in a row, also where two separately directed sections meet. */
export function fixCameraSeams(parts: Shot[][]): Shot[] {
  const out: Shot[] = [];
  for (const part of parts) {
    part.forEach((s, j) => {
      const prev = out.at(-1);
      if (j === 0 && prev && prev.camera === s.camera) {
        const alt = CAMERA_PRESETS.find((c) => c !== prev.camera && c !== "static" && c !== part[1]?.camera) ?? "slowPushIn";
        out.push({ ...s, camera: alt });
      } else out.push(s);
    });
  }
  return out;
}

/** Splits text into two halves at a sentence end near the middle (for a section the director keeps dropping). */
export function halves(text: string): [string, string] | null {
  const sentences = text.split(/(?<=[.!?…]["'”’)\]]*)\s+/).filter(Boolean);
  if (sentences.length < 2) return null;
  const total = wordCount(text);
  let acc = 0;
  let cut = 1;
  for (let k = 0; k < sentences.length - 1; k++) {
    acc += wordCount(sentences[k]!);
    cut = k + 1;
    if (acc >= total / 2) break;
  }
  return [sentences.slice(0, cut).join(" "), sentences.slice(cut).join(" ")];
}

/** Last resort so a film never stalls on the storyboard: two sentences per shot, the text itself as the picture. */
export function plainShots(text: string, bible: StoryBible): Shot[] {
  const sentences = text.split(/(?<=[.!?…]["'”’)\]]*)\s+/).filter(Boolean);
  const cams = ["slowPushIn", "panLeft", "slowPullOut", "panRight", "drift"] as const;
  const out: Shot[] = [];
  for (let k = 0; k < sentences.length; k += 2) {
    const narration = sentences.slice(k, k + 2).join(" ");
    out.push(
      StoryboardSchema.parse({
        shots: [{ id: "x", narration, visual: `Illustrate this moment: ${narration}`, characters: bible.characters.filter((c) => narration.toLowerCase().includes(c.name.toLowerCase())).map((c) => c.id), shotType: "medium", camera: cams[(k / 2) % cams.length], effects: [], transition: "cut", minDuration: 2, loop: "open", question: "" }],
      }).shots[0]!,
    );
  }
  return out;
}

/**
 * Directs one section: a try, a second try that is told what it dropped, then the section is split in two halves
 * (smaller output, which the director gets right far more often), and at the very bottom plain shots, so a long
 * film can never stall here. While a call runs, a line every 45 s shows it is still working.
 */
async function directSection(
  di: DeepInfra,
  system: string,
  base: string[],
  text: string,
  shotBudget: number,
  silent: number,
  bible: StoryBible,
  label: string,
  log: (m: string) => void,
  depth = 0,
): Promise<Shot[]> {
  let note = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const user = [
      ...base,
      `SHOT BUDGET FOR THIS SECTION: about ${shotBudget} shots, at most ${silent} silent shots.`,
      `IMMUTABLE SENTENCE IDS (assign exactly once, in order):\n${numberedNarration(text)}`,
      note,
    ]
      .filter(Boolean)
      .join("\n");
    const t0 = Date.now();
    const beat = setInterval(() => log(`    … ${label}: still directing (${Math.round((Date.now() - t0) / 1000)}s)`), 45_000);
    (beat as { unref?: () => void }).unref?.();
    try {
      const board = await di.chatJSON(system, user, DirectedBoardSchema, { temperature: attempt ? 0.3 : 0.8, label: attempt ? `${label} (retry)` : label });
      return sanitize(hydrateNarration(board, text), text, bible, log).shots;
    } catch (e) {
      if (e instanceof StoppedError) throw e;
      const msg = (e as Error).message;
      log(`  ↻ ${label}: ${msg}`);
      note = "Previous response failed validation: " + msg + ". EVERY supplied sentence ID must appear exactly once, in order. Never return narration text.";
    } finally {
      clearInterval(beat);
    }
  }
  const split = depth < 2 ? halves(text) : null;
  if (split) {
    log(`  ↪ ${label}: splitting it in two smaller halves`);
    const half = Math.max(2, Math.round(shotBudget / 2));
    const [a, b] = await Promise.all(
      split.map((t, k) => directSection(di, system, base, t, half, Math.round(silent / 2), bible, `${label}${k ? "b" : "a"}`, log, depth + 1)),
    );
    return [...a!, ...b!];
  }
  log(`  ⚠ ${label}: the director kept dropping text; using plain shots for these lines`);
  return plainShots(text, bible);
}
