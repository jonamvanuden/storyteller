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

/**
 * The first line is the thumbnail of the ears: a viewer who hears only line 1 must know what the story is about AND
 * feel the wrongness. Only the opening is rewritten; everything after it stays the author's words.
 */
const HOOK_SYSTEM = `You are a hook editor for narrated short-form horror and drama (YouTube Shorts / TikTok story channels).
Most viewers decide in the FIRST SENTENCE whether to swipe away. Your only job is the opening.

The first sentence must SAY IT ALL: the story's premise AND the impossible / wrong thing about it, in one breath.
- At most 12 words. Plain, concrete words. Present tense where it fits.
- Formula: an ordinary thing + the one detail that cannot be true. Someone who hears only this sentence knows exactly
  what the story is about and needs to know how or why.
- Use the story's biggest reveal or strangest fact, even if the original only gets to it later.
- No scene-setting, no "Every night...", no "This is the story of", no names the viewer doesn't know yet, no questions
  like "Have you ever...", no spoilers of the ending.

Examples:
  BEFORE: "Every night at 3:12, the same user logs in to the company's AI. Her name is Lena Hart. She built this model. She died fourteen months ago."
  AFTER:  "Our AI talks to a dead woman every night at 3:12. Her name was Lena Hart. She built it."
  BEFORE: "My grandmother lived alone in the farmhouse for forty years. After the funeral we found her diary."
  AFTER:  "My grandmother's diary has entries dated after her funeral. She lived alone in the farmhouse for forty years."
  BEFORE: "The new baby monitor was a gift from my sister. It worked perfectly the first week."
  AFTER:  "Our baby monitor picks up a second child breathing. It was a gift from my sister."

Then make the next one or two sentences flow from the new first line: drop or merge facts the hook now already says,
so nothing is told twice. Change NOTHING after that: the rest of the script stays word for word, same order.
If the first sentence already does all of this, return the script unchanged with "changed": false.

JSON shape: {"hook": string (the new first sentence), "changed": boolean, "script": string (the full script)}`;

const HookSchema = z.object({ hook: z.string().default(""), changed: z.boolean().catch(true).default(true), script: z.string().min(20) });

export interface HookResult {
  script: string;
  changed: boolean;
  /** first sentence before and after */
  before: string;
  after: string;
}

export function firstSentence(text: string) {
  const t = text.trim();
  const m = t.match(/^[\s\S]*?[.!?…]["”’)]?(?=\s|$)/);
  return (m ? m[0] : t.split("\n")[0] ?? t).trim();
}

export async function sharpenHook(di: DeepInfra, script: string): Promise<HookResult> {
  const before = firstSentence(script);
  const r = await di.chatJSON(HOOK_SYSTEM, `SCRIPT:\n"""\n${script.trim()}\n"""`, HookSchema, { temperature: 0.7, label: "hook" });
  const out = r.script.trim();
  // a hook editor that rewrote the whole story (or lost most of it) is not trusted: keep the author's script
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  if (!r.changed || words(out) < words(script) * 0.7 || words(out) > words(script) * 1.3) return { script: script.trim(), changed: false, before, after: before };
  return { script: out, changed: out !== script.trim(), before, after: firstSentence(out) };
}
