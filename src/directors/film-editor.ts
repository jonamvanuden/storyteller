import type { StorytellerConfig } from "../config.js";
import type { NarrationClip, Storyboard, Timeline } from "../types.js";

/** Pause after narration so lines can land before the cut. */
export const TAIL_PAD = 0.45;

/**
 * Builds the master timeline from the storyboard and the REAL narration durations
 * (never estimated dialogue lengths).
 */
export function editTimeline(
  projectId: string,
  board: Storyboard,
  clips: NarrationClip[],
  cfg: StorytellerConfig,
): Timeline {
  let t = 0;
  const shots = board.shots.map((s) => {
    const clip = clips.find((c) => c.shotId === s.id);
    const spoken = clip?.file ? clip.duration + TAIL_PAD : 0;
    const duration = round(Math.max(s.minDuration, spoken));
    const shot = {
      id: s.id,
      start: round(t),
      duration,
      image: `shots/${s.id}.png`,
      audio: clip?.file ?? null,
      camera: s.camera,
      effects: s.effects,
      transition: s.transition,
      caption: s.narration,
    };
    t += duration;
    return shot;
  });
  return {
    projectId,
    fps: cfg.fps,
    width: cfg.width,
    height: cfg.height,
    duration: round(t),
    shots,
    music: cfg.music,
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;
