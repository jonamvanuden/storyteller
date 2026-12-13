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
- Only cast beings with a VISIBLE, FIXED look (a face, hair, clothes). Do NOT cast presences without one: a voice,
  a ghost heard but not seen, a silhouette, a shadow, an unseen "someone", a featureless figure. Those are drawn per
  shot from the script ("a dark silhouette in the doorway"); a reference portrait of them comes out as a random person.
- narrator.gender: pick the voice that fits the story's tone.

JSON shape:
{"title":string,"logline":string,"genre":string,"setting":string,"tone":string,"themes":string[],
 "narrator":{"persona":string,"gender":"male"|"female"|"neutral"},
 "characters":[{"id":string,"name":string,"role":string,"age":number|string,"personality":string,"appearance":string,"outfit":string}],
 "locations":[{"id":string,"name":string,"description":string}],
 "emotionalArc":string[]}`;

/** No fixed look to draw: a portrait of these comes out as some random person and then poisons every panel. */
const NO_FIXED_LOOK = /\b(silhouett\w*|shadowy|shadow (figure|being|creature|form|man|woman)|made of shadows?|featureless|faceless|indistinct|formless|shapeless|amorphous|invisible|unseen|disembodied|only heard|never seen|apparition)\b/i;

/** Characters that should get a reference portrait. Ones without a fixed look are drawn per shot instead. */
export function castable(c: StoryBible["characters"][number]) {
  return !NO_FIXED_LOOK.test(`${c.name} ${c.role} ${c.appearance} ${c.outfit ?? ""}`);
}

export async function analyzeStory(di: DeepInfra, script: string): Promise<{ bible: StoryBible; uncast: StoryBible["characters"] }> {
  const bible = await di.chatJSON(SYSTEM, `SCRIPT:\n"""\n${script}\n"""`, StoryBibleSchema, { temperature: 0.6, label: "story analysis" });
  const uncast = bible.characters.filter((c) => !castable(c));
  return { bible: { ...bible, characters: bible.characters.filter(castable) }, uncast };
}
