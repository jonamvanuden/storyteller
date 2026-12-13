/**
 * Music library: build and label background tracks once, then every film picks the best-fitting one
 * instead of paying for a new AI score.
 *
 *   music-library/
 *     library.json            { tracks: [{ id, title, file, mood, tags, bpm, prompt, seconds, source, created }] }
 *     <id>.mp3 | .wav         the audio
 *
 * Tracks get there three ways: `storyteller music add` (ACE-Step makes one from a label + hint),
 * `storyteller music import <file>` (your own audio), and automatically: every AI score a film makes
 * is saved here with its labels, so the library grows by itself.
 */
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { DeepInfra } from "./providers/deepinfra.js";
import type { StoryBible, Storyboard, Style } from "./types.js";
import { mediaDuration } from "./engine/ffmpeg.js";

export const TrackSchema = z.object({
  id: z.string(),
  title: z.string(),
  file: z.string(),
  mood: z.string().default(""),
  tags: z.array(z.string()).default([]),
  bpm: z.number().optional(),
  prompt: z.string().default(""),
  seconds: z.number().default(0),
  source: z.enum(["ai", "import", "film"]).default("ai"),
  created: z.string().default(""),
});
export type Track = z.infer<typeof TrackSchema>;
const IndexSchema = z.object({ tracks: z.array(TrackSchema).default([]) });

/** Longest piece ACE-Step makes in one go. */
export const MAX_TRACK_SECONDS = 240;
const AUDIO_EXT = [".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"];

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "track";
const normTags = (tags: string[]) => [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
const extOf = (audio: Buffer) => (audio.subarray(0, 4).toString("ascii") === "RIFF" ? "wav" : "mp3");

export class MusicLibrary {
  constructor(readonly dir: string) {}

  private get indexFile() {
    return path.join(this.dir, "library.json");
  }

  async list(): Promise<Track[]> {
    if (!existsSync(this.indexFile)) return [];
    try {
      return IndexSchema.parse(JSON.parse(await fs.readFile(this.indexFile, "utf8"))).tracks.filter((t) => existsSync(this.path(t)));
    } catch {
      return [];
    }
  }

  path(t: Track) {
    return path.join(this.dir, t.file);
  }

  private async save(tracks: Track[]) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(this.indexFile, JSON.stringify({ tracks }, null, 2));
  }

  private async uniqueId(title: string) {
    const taken = new Set((await this.list()).map((t) => t.id));
    const base = slugify(title);
    let id = base;
    for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
    return id;
  }

  /** Store audio bytes as a new track. */
  async add(audio: Buffer, meta: Omit<Track, "id" | "file" | "seconds" | "created"> & { ext?: string }): Promise<Track> {
    await fs.mkdir(this.dir, { recursive: true });
    const id = await this.uniqueId(meta.title);
    const file = `${id}.${(meta.ext ?? extOf(audio)).replace(/^\./, "")}`;
    await fs.writeFile(path.join(this.dir, file), audio);
    const seconds = await mediaDuration(path.join(this.dir, file)).catch(() => 0);
    const { ext: _ext, ...rest } = meta;
    const track = TrackSchema.parse({ ...rest, tags: normTags(meta.tags), id, file, seconds: Math.round(seconds), created: new Date().toISOString() });
    await this.save([...(await this.list()), track]);
    return track;
  }

  /** Copy one of your own audio files in. */
  async import(file: string, meta: { title?: string; mood?: string; tags?: string[] }): Promise<Track> {
    const ext = path.extname(file).toLowerCase();
    if (!AUDIO_EXT.includes(ext)) throw new Error(`not an audio file: ${file} (${AUDIO_EXT.join(", ")})`);
    return this.add(await fs.readFile(file), {
      title: meta.title || path.basename(file, ext),
      mood: meta.mood ?? "",
      tags: meta.tags ?? [],
      prompt: "",
      source: "import",
      ext,
    });
  }

  async remove(id: string): Promise<boolean> {
    const tracks = await this.list();
    const t = tracks.find((x) => x.id === id);
    if (!t) return false;
    await fs.rm(this.path(t), { force: true });
    await this.save(tracks.filter((x) => x.id !== id));
    return true;
  }

  /** Relabel a track (title, mood, tags). */
  async label(id: string, meta: { title?: string; mood?: string; tags?: string[] }): Promise<Track> {
    const tracks = await this.list();
    const t = tracks.find((x) => x.id === id);
    if (!t) throw new Error(`no track "${id}"`);
    if (meta.title) t.title = meta.title;
    if (meta.mood !== undefined) t.mood = meta.mood;
    if (meta.tags) t.tags = normTags(meta.tags);
    await this.save(tracks);
    return t;
  }
}

// ─── building: label + hint → AI track ─────────────────────────────────────────────────────────

const BriefSchema = z.object({
  prompt: z.string().min(10),
  mood: z.string().default(""),
  bpm: z.number().optional(),
  tags: z.array(z.string()).default([]),
});

const LIBRARY_SYSTEM = `You are the music director of a studio that makes narrated illustrated short films. You are building a
library of reusable instrumental background tracks; each will later be picked for many different films.
From the label and description, write the brief for ONE track.

Rules:
- Instrumental only: no vocals, no choir singing words, no lyrics.
- It sits UNDER narration: sparse, atmospheric, no busy lead in the speech range; it must loop without feeling repetitive.
- "prompt" is a dense comma-separated tag list for a text-to-music model: genre, 3-5 instruments, mood words, tempo in bpm,
  texture, and always end with "instrumental, no vocals, cinematic underscore". Never name real artists, songs or franchises.
- "tags": 5-10 lowercase labels someone choosing music for a film would search for: genres (horror, romance, sci-fi...),
  moods (tense, melancholic, hopeful...), energy (slow, building, driving) and scenes (chase, night, rain, reveal...).

JSON shape: {"prompt":string,"mood":string,"bpm":number,"tags":string[]}`;

/** Make one library track with ACE-Step: the music director turns your label/hint into a prompt and tags. */
export async function generateTrack(
  di: DeepInfra,
  lib: MusicLibrary,
  opts: { title: string; hint?: string; prompt?: string; mood?: string; tags?: string[]; seconds?: number },
): Promise<Track> {
  let brief: z.infer<typeof BriefSchema>;
  if (opts.prompt) {
    brief = { prompt: opts.prompt, mood: opts.mood ?? "", tags: [] };
  } else {
    brief = await di.chatJSON(
      LIBRARY_SYSTEM,
      [`LABEL: ${opts.title}`, opts.hint ? `DESCRIPTION: ${opts.hint}` : "", opts.mood ? `MOOD: ${opts.mood}` : "", opts.tags?.length ? `MUST HAVE TAGS: ${opts.tags.join(", ")}` : ""]
        .filter(Boolean)
        .join("\n"),
      BriefSchema,
      { temperature: 0.8, label: "library brief" },
    );
  }
  if (!/instrumental/i.test(brief.prompt)) brief.prompt += ", instrumental, no vocals";
  const seconds = Math.max(30, Math.min(MAX_TRACK_SECONDS, Math.round(opts.seconds ?? 180)));
  const audio = await di.generateMusic(brief.prompt, seconds, `library ${opts.title}`);
  return lib.add(audio, {
    title: opts.title,
    mood: opts.mood || brief.mood,
    tags: [...(opts.tags ?? []), ...brief.tags],
    bpm: brief.bpm,
    prompt: brief.prompt,
    source: "ai",
  });
}

// ─── choosing: film → best track ───────────────────────────────────────────────────────────────

const PickSchema = z.object({ id: z.string(), reason: z.string().default("") });

const PICK_SYSTEM = `You are the music supervisor of a narrated illustrated film. Pick the ONE background track from the
library that fits the film best: genre first, then the emotional arc and the shot moods, then the energy and tempo.
It plays under a narrator for the whole film. Only choose an id from the list.

JSON shape: {"id":string,"reason":string}`;

/** What a film is about, as words to match against track labels. */
function filmWords(bible: StoryBible, style: Style | null, board: Storyboard | null, hint: string | null) {
  return [bible.genre, bible.tone, bible.setting, ...(bible.themes ?? []), ...bible.emotionalArc, style?.atmosphere ?? "", hint ?? "", ...(board?.shots ?? []).map((s) => s.mood)].join(" ");
}

/** No-LLM fallback: the track whose labels share the most words with the film. */
export function matchByLabels(tracks: Track[], words: string): Track | null {
  const bag = new Set(words.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  let best: Track | null = null;
  let bestScore = -1;
  for (const t of tracks) {
    const labels = [...t.tags, ...t.mood.toLowerCase().split(/[^a-z0-9]+/), ...t.title.toLowerCase().split(/[^a-z0-9]+/)];
    const score = labels.filter((w) => w.length > 2 && bag.has(w)).length * 2 + (t.tags.some((g) => bag.has(g)) ? 1 : 0);
    if (score > bestScore) [best, bestScore] = [t, score];
  }
  return best;
}

export async function pickTrack(
  di: DeepInfra,
  tracks: Track[],
  bible: StoryBible,
  style: Style | null,
  board: Storyboard | null,
  hint: string | null,
): Promise<{ track: Track; reason: string; by: "llm" | "labels" }> {
  if (!tracks.length) throw new Error("the music library is empty");
  if (tracks.length === 1) return { track: tracks[0]!, reason: "only track in the library", by: "labels" };
  const moods = (board?.shots ?? []).map((s) => s.mood).filter(Boolean);
  const user = [
    `FILM: ${bible.title} · ${bible.genre} · ${bible.tone}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    moods.length ? `SHOT MOODS IN ORDER: ${moods.join(" → ")}` : "",
    style ? `LOOK: ${style.name} — ${style.atmosphere}` : "",
    hint ? `THE PRODUCER WANTS: ${hint}` : "",
    `LIBRARY:\n${tracks.map((t) => `- id=${t.id} | "${t.title}" | mood: ${t.mood || "-"} | tags: ${t.tags.join(", ") || "-"}${t.bpm ? ` | ${t.bpm} bpm` : ""}${t.seconds ? ` | ${t.seconds}s` : ""}`).join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const pick = await di.chatJSON(PICK_SYSTEM, user, PickSchema, { temperature: 0.2, label: "pick library track" });
    const t = tracks.find((x) => x.id === pick.id.trim());
    if (t) return { track: t, reason: pick.reason, by: "llm" };
  } catch {
    /* fall through to label matching */
  }
  return { track: matchByLabels(tracks, filmWords(bible, style, board, hint))!, reason: "best label match", by: "labels" };
}
