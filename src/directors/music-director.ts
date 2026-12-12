import { z } from "zod";
import type { DeepInfra } from "../providers/deepinfra.js";
import type { StoryBible, Storyboard, Style } from "../types.js";

export const ScoreBriefSchema = z.object({
  /** Comma-separated style tags for the music model. */
  prompt: z.string().min(10),
  mood: z.string().default(""),
  bpm: z.number().optional(),
});
export type ScoreBrief = z.infer<typeof ScoreBriefSchema>;

const SYSTEM = `You are the music director of a narrated illustrated film. You write the brief for ONE instrumental
background score that plays under a single narrator for the whole film.

Rules:
- Instrumental only: no vocals, no choir singing words, no lyrics.
- It sits UNDER narration: favour sparse, atmospheric arrangements; avoid busy leads in the speech range.
- Follow the emotional arc from start to end (e.g. "starts sparse and eerie, swells to a tense climax, resolves softly").
- "prompt" is a dense comma-separated tag list for a text-to-music model: genre, 3-5 instruments, mood words,
  tempo in bpm, texture, the arc, and always end with "instrumental, no vocals, cinematic underscore".
- Never name real artists, composers, songs or franchises.

JSON shape: {"prompt":string,"mood":string,"bpm":number}`;

export async function scoreFilm(
  di: DeepInfra,
  bible: StoryBible,
  style: Style,
  board: Storyboard,
  seconds: number,
  hint: string | null,
): Promise<ScoreBrief> {
  const moods = board.shots.map((s) => s.mood).filter(Boolean);
  const user = [
    `TITLE: ${bible.title}`,
    `GENRE: ${bible.genre} · SETTING: ${bible.setting} · TONE: ${bible.tone}`,
    `VISUAL STYLE: ${style.name} — ${style.atmosphere}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    `SHOT MOODS IN ORDER: ${moods.join(" → ")}`,
    `LENGTH: ${Math.round(seconds)} seconds`,
    hint ? `THE PRODUCER WANTS: ${hint}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const brief = await di.chatJSON(SYSTEM, user, ScoreBriefSchema, { temperature: 0.8, label: "score brief" });
  if (!/instrumental/i.test(brief.prompt)) brief.prompt += ", instrumental, no vocals";
  return brief;
}
