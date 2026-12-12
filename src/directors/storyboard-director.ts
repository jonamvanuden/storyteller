import type { DeepInfra } from "../providers/deepinfra.js";
import { CAMERA_PRESETS, EFFECTS, SHOT_TYPES, TRANSITIONS, StoryboardSchema, type StoryBible, type Storyboard, type Style } from "../types.js";
import { normalizeText } from "../util.js";

const SYSTEM = `You are the director of a narrated manga film. You do not just cut the script every few seconds:
you decide what the audience should SEE and FEEL at each moment, like a film director storyboarding.

Hard rules:
- ONE narrator reads the script. Split the script into shots; the "narration" fields, concatenated in order,
  must reproduce the ENTIRE script VERBATIM (same words, same order, nothing added, nothing dropped).
- Each narrated shot carries one sentence or a meaningful phrase (roughly 3-20 words).
- You MAY add silent shots (narration "") for reactions, pauses, symbolism or emotional holds; give them minDuration 1.5-4.
- Show things the script implies but does not state: establishing shots, symbolic inserts, flashbacks, reaction close-ups.
- Vary shot types and cameras. Use stillness and silence on purpose.
- "visual" is a concrete drawing instruction for one manga panel (who, doing what, where, composition, expression, lighting). Never put text, captions or speech bubbles in the panel.
- "characters" only lists ids from the cast that are VISIBLY drawn in that panel. "location" is a location id or omitted.
- This is a MOVING film, not a slideshow. Every narrated shot gets camera movement.
  "static" is allowed for at most one silent hold in the whole film. Never use the same camera on two shots in a row.
- shotType: ${SHOT_TYPES.join(" | ")}
- camera: ${CAMERA_PRESETS.join(" | ")}
  slowPushIn = emotion/realisation, slowPullOut = isolation/reveal of scale, pans = reveal environments,
  impactZoom/crashZoom/shake = shocks and twists, dutchTilt = unease/wrongness, drift = calm breathing hold.
- effects (0-3 per shot, use them!): ${EFFECTS.join(" | ")}
  speedLines = sudden focus/shock on a face, actionLines = motion, halftone = manga texture, rain/dust = atmosphere
  (if the story has rain, put rain on every outdoor shot), glitch = digital/supernatural wrongness, flash = impact,
  flashback = memories.
- transition INTO this shot: ${TRANSITIONS.join(" | ")}
  cut = default, flash = shock/impact, slash = dramatic beat change, whip = fast energy, zoom = diving into a detail,
  wipe = time passing, fade = flashbacks and the ending. Use at least 3 different transitions in the film.

JSON shape:
{"shots":[{"id":"shot_001","narration":string,"visual":string,"characters":string[],"location"?:string,
  "shotType":string,"camera":string,"mood":string,"effects":string[],"transition":"cut"|"fade","minDuration":number}]}`;

export async function storyboard(
  di: DeepInfra,
  script: string,
  bible: StoryBible,
  style: Style,
  targetSeconds: number | null,
  log: (m: string) => void = () => {},
): Promise<Storyboard> {
  const user = [
    `STYLE: ${style.name} — ${style.atmosphere}`,
    `CAST: ${bible.characters.map((c) => `${c.id} (${c.name}, ${c.role})`).join(", ") || "none"}`,
    `LOCATIONS: ${bible.locations.map((l) => `${l.id} (${l.name})`).join(", ") || "none"}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    targetSeconds ? `TARGET LENGTH: about ${targetSeconds} seconds` : "",
    `SCRIPT:\n"""\n${script}\n"""`,
  ]
    .filter(Boolean)
    .join("\n");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const board = await di.chatJSON(SYSTEM, user, StoryboardSchema, { temperature: 0.8 });
    try {
      return sanitize(board, script, bible, log);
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
