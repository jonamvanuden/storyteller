import { z } from "zod";
import type { DeepInfra } from "../providers/deepinfra.js";
import { ffmpeg, mediaDuration } from "../engine/ffmpeg.js";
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

// ─── Long films: one score in acts, crossfaded into a single track ─────────────────────────────

/** Longest piece the music model makes in one go. */
export const ACT_MAX_SECONDS = 240;
/** Overlap between two acts. */
export const ACT_CROSSFADE = 4;
/** Extra seconds after the film so the end fade never runs out of music. */
const TAIL = 6;

export interface Act {
  start: number;
  end: number;
}

/**
 * Splits a film into acts of at most ACT_MAX_SECONDS (crossfade and tail included): roughly one act per
 * 4 minutes, so a 12-minute film gets 3 to 4. Act changes land on a shot cut when one is close enough.
 */
export function planActs(duration: number, shotStarts: number[], maxSeconds = ACT_MAX_SECONDS, xf = ACT_CROSSFADE): Act[] {
  if (duration + TAIL <= maxSeconds) return [{ start: 0, end: duration }];
  const usable = maxSeconds - Math.max(xf, TAIL);
  const n = Math.ceil(duration / usable);
  const ideal = duration / n;
  const cuts: number[] = [];
  for (let k = 1; k < n; k++) {
    const target = k * ideal;
    const prev = cuts.at(-1) ?? 0;
    const near = shotStarts
      .filter((t) => Math.abs(t - target) <= ideal * 0.2 && t - prev > 0 && t - prev <= usable)
      .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
    cuts.push(near ?? target);
  }
  const bounds = [0, ...cuts, duration];
  const acts = bounds.slice(0, -1).map((start, i) => ({ start, end: bounds[i + 1]! }));
  // snapping must never make the last act too long for the music model
  if (acts.at(-1)!.end - acts.at(-1)!.start > usable) return bounds.slice(0, -1).map((_, i) => ({ start: i * ideal, end: (i + 1) * ideal }));
  return acts;
}

/** Seconds of music to request for each act: its length plus the overlap into the next (or the tail). */
export const actRequestSeconds = (acts: Act[], i: number, xf = ACT_CROSSFADE) =>
  Math.min(ACT_MAX_SECONDS, Math.ceil(acts[i]!.end - acts[i]!.start + (i === acts.length - 1 ? TAIL : xf)));

export const ActsBriefSchema = z.object({ acts: z.array(ScoreBriefSchema).min(1) });

const ACTS_SYSTEM = `You are the music director of a long narrated illustrated film. The score is made in ACTS that are crossfaded
into one continuous instrumental track under a single narrator. Write one brief per act.

Rules:
- It must sound like ONE score: keep the same core instruments, key and sonic palette in every act; change intensity,
  tempo (within about 15 bpm), density and mood to follow that act's part of the story.
- Act 1 sets the world up; the middle acts build tension; the last act carries the climax and ends unresolved and quiet.
- Instrumental only: no vocals, no choir singing words, no lyrics.
- It sits UNDER narration: favour sparse, atmospheric arrangements; avoid busy leads in the speech range.
- Each "prompt" is a dense comma-separated tag list for a text-to-music model: genre, 3-5 instruments, mood words,
  tempo in bpm, texture, and always end with "instrumental, no vocals, cinematic underscore".
- Never name real artists, composers, songs or franchises.

JSON shape: {"acts":[{"prompt":string,"mood":string,"bpm":number}]}`;

/** One brief per act, written together so the acts share one palette. */
export async function scoreActs(
  di: DeepInfra,
  bible: StoryBible,
  style: Style,
  board: Storyboard,
  timeline: { shots: { id: string; start: number }[] },
  acts: Act[],
  hint: string | null,
): Promise<ScoreBrief[]> {
  const startOf = new Map(timeline.shots.map((s) => [s.id, s.start]));
  const actLines = acts.map((a, i) => {
    const moods = board.shots
      .filter((s) => {
        const t = startOf.get(s.id);
        return t !== undefined && t >= a.start && (t < a.end || i === acts.length - 1);
      })
      .map((s) => s.mood)
      .filter(Boolean);
    return `ACT ${i + 1} (${Math.round(a.start)}s–${Math.round(a.end)}s): ${moods.join(" → ") || "-"}`;
  });
  const user = [
    `TITLE: ${bible.title}`,
    `GENRE: ${bible.genre} · SETTING: ${bible.setting} · TONE: ${bible.tone}`,
    `VISUAL STYLE: ${style.name} — ${style.atmosphere}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    `NUMBER OF ACTS: ${acts.length}`,
    `SHOT MOODS PER ACT:\n${actLines.join("\n")}`,
    hint ? `THE PRODUCER WANTS: ${hint}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const out = await di.chatJSON(ACTS_SYSTEM, user, ActsBriefSchema, { temperature: 0.8, label: "score brief (acts)" });
  const briefs = acts.map((_, i) => ({ ...(out.acts[Math.min(i, out.acts.length - 1)]!) }));
  for (const b of briefs) if (!/instrumental/i.test(b.prompt)) b.prompt += ", instrumental, no vocals";
  return briefs;
}

/** Crossfades the act files, in order, into one track. */
export async function joinActs(files: string[], out: string, xf = ACT_CROSSFADE) {
  const lengths = await Promise.all(files.map((f) => mediaDuration(f)));
  const d = Math.max(0.1, Math.min(xf, ...lengths.map((l) => l / 2)));
  const prep = files.map((_, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=stereo[p${i}]`);
  const chain: string[] = [];
  let last = "p0";
  for (let i = 1; i < files.length; i++) {
    const next = i === files.length - 1 ? "out" : `x${i}`;
    chain.push(`[${last}][p${i}]acrossfade=d=${d.toFixed(2)}:c1=tri:c2=tri[${next}]`);
    last = next;
  }
  await ffmpeg([...files.flatMap((f) => ["-i", f]), "-filter_complex", [...prep, ...chain].join(";"), "-map", "[out]", out]);
}
