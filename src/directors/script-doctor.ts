import { z } from "zod";
import type { DeepInfra } from "../providers/deepinfra.js";

const SYSTEM = `You are a script doctor for addictive short-form narrated drama (YouTube Shorts / TikTok story channels).
Rewrite the narration so the viewer cannot stop watching, using open and close loops:

- Line 1 is a COLD-OPEN HOOK: a bold promise or question taken from the story's biggest moment
  ("One of these four people will betray the others tonight.").
- Open loops constantly: plant a question, keep it open for a few lines, then close it, and in the same breath
  open a new one ("...and that's when she saw it. But that wasn't the strangest part.").
- Short, punchy sentences. Present-tense urgency where it fits. One idea per line.
- Keep every character, name, place and key fact of the original. You may reorder events, foreshadow and add
  connective hooks, but do not invent a different plot.
- The ending pays off the main question but leaves ONE new question open (a cliffhanger for part 2).
- Plain narration only: no headings, no stage directions, no emojis, no hashtags. Dialogue is allowed in quotes.
- Keep roughly the same length as the original (±25%).

JSON shape: {"script":string}`;

const Schema = z.object({ script: z.string().min(20) });

export async function rewriteForRetention(di: DeepInfra, script: string): Promise<string> {
  const { script: out } = await di.chatJSON(SYSTEM, `ORIGINAL SCRIPT:\n"""\n${script}\n"""`, Schema, { temperature: 0.8, label: "script rewrite" });
  return out.trim();
}
