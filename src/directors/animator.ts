import { promises as fs } from "node:fs";
import type { StorytellerConfig } from "../config.js";
import { ffmpeg, mediaDuration } from "../engine/ffmpeg.js";
import type { Project } from "../project.js";
import type { DeepInfra } from "../providers/deepinfra.js";
import type { Shot, Style } from "../types.js";

/**
 * "Add animations": a few panels become short clips (Wan 2.2 14B image-to-video on your PC). The panel is frame 0
 * of its clip, so shot 1 still opens hard on the exact first image. Clips are inserted as they come back: no
 * art check on them. Everything lives in shots/anim/, so redrawing the panels also drops their clips.
 */
export const ANIM_DIR = "shots/anim";
export const ANIM_MANIFEST = `${ANIM_DIR}/animations.json`;

export interface AnimationClip {
  shotId: string;
  /** shots/anim/<id>.mp4 */
  file: string;
  /** The clip's last frame (shots/anim/<id>.last.png), held for the rest of the shot. */
  hold: string;
  seconds: number;
  prompt: string;
}

export interface Animations {
  /** The shots picked for a clip. */
  picked: string[];
  clips: AnimationClip[];
  /** Picked shots whose clip could not be made (they stay stills; Resume tries them again). */
  failed: { shotId: string; error: string }[];
}

const ACTION_CAMERAS = new Set(["impactZoom", "crashZoom", "shake"]);
const ACTION_FX = new Set(["speedLines", "actionLines", "shake", "flash", "glitch"]);
const MOTION = /\b(run|runs|running|leap|jump|fall|falls|falling|fight|swing|strike|punch|explod|burst|crash|chase|spin|turn|turns|reach|reaches|grab|throw|wind|rain|storm|fire|flame|smoke|wave|waves|fly|flying|rush|lunge|lunges|scream|shout|tear|tears|blood)\w*/i;

/** How much a shot gains from moving: action cameras and effects, words of movement, people in frame. */
export function motionScore(s: Shot): number {
  let n = 0;
  if (ACTION_CAMERAS.has(s.camera)) n += 3;
  n += 2 * s.effects.filter((e) => ACTION_FX.has(e)).length;
  if (s.effects.includes("rain") || s.effects.includes("dust")) n += 1;
  if (MOTION.test(`${s.visual} ${s.acting}`)) n += 2;
  if (s.loop === "close" || s.loop === "cliffhanger" || s.loop === "closeOpen") n += 1;
  if (s.characters.length) n += 1;
  if (s.shotType === "establishing") n -= 1;
  return n;
}

/**
 * Which shots get a clip: always shot 1 (the hook), then the most dynamic shot in each equal part of the rest of
 * the film, so the clips are spread out instead of bunched. Deterministic, no API call.
 */
export function pickAnimatedShots(shots: Shot[], count: number): Shot[] {
  if (count <= 0 || !shots.length) return [];
  if (shots.length <= count) return [...shots];
  const rest = shots.slice(1);
  const parts = count - 1;
  const picked: Shot[] = [shots[0]!];
  for (let k = 0; k < parts; k++) {
    const seg = rest.slice(Math.floor((k * rest.length) / parts), Math.floor(((k + 1) * rest.length) / parts));
    // highest score wins; on a tie the shot nearest the middle of its part
    const mid = (seg.length - 1) / 2;
    const best = seg.reduce<{ s: Shot; score: number; d: number } | null>((b, s, i) => {
      const score = motionScore(s);
      const d = Math.abs(i - mid);
      return !b || score > b.score || (score === b.score && d < b.d) ? { s, score, d } : b;
    }, null);
    if (best) picked.push(best.s);
  }
  return picked;
}

/** The motion prompt for Wan: what's in the panel and how it moves; the drawing itself must not change. */
export function motionPrompt(shot: Shot, style?: Style | null): string {
  const clean = (t: string) => t.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  const parts = [
    clean(shot.visual),
    shot.acting ? clean(shot.acting) : "",
    shot.mood ? `mood: ${clean(shot.mood)}` : "",
    shot.effects.includes("rain") ? "rain keeps falling" : shot.effects.includes("dust") ? "dust drifts through the air" : "",
    "subtle natural motion: hair, clothes and light move, characters breathe and blink, small gestures follow the acting",
    "the camera stays still",
    `keep the exact drawing style, ink lines and colours of the image${style?.name ? ` (${clean(style.name)})` : ""}, no morphing`,
  ].filter(Boolean);
  return parts.join(". ").slice(0, 900);
}

/**
 * Makes the missing clips one after another (a single GPU) and writes the manifest. A clip that fails is logged and
 * its shot stays a still; the film still finishes.
 */
export async function animateShots(
  di: DeepInfra,
  project: Project,
  shots: Shot[],
  style: Style | null,
  cfg: Pick<StorytellerConfig, "animateCount" | "animateSeconds" | "animateSize" | "animateBaseUrl">,
  log: (m: string) => void,
  shouldStop: () => boolean = () => false,
): Promise<Animations> {
  const picked = pickAnimatedShots(shots, cfg.animateCount);
  log(`  🎞 animations: ${picked.map((s) => s.id.replace("shot_", "#")).join(", ")} · ${cfg.animateSeconds}s each · Wan 2.2 14B on ${cfg.animateBaseUrl}`);
  const out: Animations = { picked: picked.map((s) => s.id), clips: [], failed: [] };
  for (const shot of picked) {
    if (shouldStop()) break;
    const file = `${ANIM_DIR}/${shot.id}.mp4`;
    const hold = `${ANIM_DIR}/${shot.id}.last.png`;
    const prompt = motionPrompt(shot, style);
    try {
      if (!project.has(file) || !project.has(hold)) {
        log(`  🎬 ${shot.id}: ${prompt.slice(0, 100)}${prompt.length > 100 ? "…" : ""}`);
        const panel = await fs.readFile(project.p(`shots/${shot.id}.png`));
        const { video } = await di.animateImage(panel, prompt, { seconds: cfg.animateSeconds, size: cfg.animateSize, label: `animate ${shot.id}` });
        await project.write(file, video);
        await lastFrame(project.p(file), project.p(hold));
      }
      out.clips.push({ shotId: shot.id, file, hold, seconds: Math.round((await mediaDuration(project.p(file))) * 1000) / 1000, prompt });
    } catch (e) {
      if ((e as Error).name === "StoppedError") throw e;
      const error = (e as Error).message.split("\n")[0]!.slice(0, 300);
      await project.remove(file);
      await project.remove(hold);
      out.failed.push({ shotId: shot.id, error });
      log(`  ⚠ ${shot.id}: no animation (${error}); this shot stays a still, Resume tries it again`);
    }
  }
  await project.writeJson(ANIM_MANIFEST, out);
  if (out.clips.length) log(`  🎞 ${out.clips.length}/${picked.length} animation${picked.length === 1 ? "" : "s"} ready`);
  return out;
}

/** The clip's last frame as a PNG. */
async function lastFrame(video: string, png: string) {
  await ffmpeg(["-sseof", "-0.25", "-i", video, "-update", "1", png]).catch(() =>
    // very short clips: -sseof can land before the start; decode the whole clip and keep the last frame
    ffmpeg(["-i", video, "-update", "1", png]),
  );
}
