import type { DeepInfra } from "../providers/deepinfra.js";
import { StoryBibleSchema, type StoryBible } from "../types.js";

const SYSTEM = `You are the story analyst of an illustrated film studio. You read a narrated script and produce the story bible:
the single source of truth for art direction, casting, world building and storyboarding.

Rules:
- The film has ONE narrator who reads the script. Characters never speak aloud; they are only drawn.
- Invent concrete, drawable visual identities for every recurring character, even if the script gives none.
  "appearance" must be specific (age look, hair, eyes, build, one distinguishing feature). "outfit" is their default clothing.
- Character and location ids are lowercase snake_case and stable (e.g. "daniel", "automated_factory").
- Cast EVERY person who will be visibly drawn, including people only seen in a photo, memory or flashback
  (e.g. a grandfather in an old picture) and their younger/older versions if the story shows them. Uncast people
  get drawn without a reference and break the film's visual consistency. Include every distinct location.
- narrator.gender: pick the voice that fits the story's tone.

JSON shape:
{"title":string,"logline":string,"genre":string,"setting":string,"tone":string,"themes":string[],
 "narrator":{"persona":string,"gender":"male"|"female"|"neutral"},
 "characters":[{"id":string,"name":string,"role":string,"age":number|string,"personality":string,"appearance":string,"outfit":string}],
 "locations":[{"id":string,"name":string,"description":string}],
 "emotionalArc":string[]}`;

export async function analyzeStory(di: DeepInfra, script: string): Promise<StoryBible> {
  return di.chatJSON(SYSTEM, `SCRIPT:\n"""\n${script}\n"""`, StoryBibleSchema, { temperature: 0.6, label: "story analysis" });
}
