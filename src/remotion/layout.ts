import type { Timeline, TimelineShot, Transition } from "../types.js";

export interface ShotLayout {
  shot: TimelineShot;
  /** First frame of the shot (narration starts here). */
  from: number;
  /** Frames the shot owns. */
  frames: number;
  /** Frames the shot starts early, drawn over the previous one, for its transition. */
  lead: number;
  speechFrames: number;
}

export function transitionFrames(t: Transition | string, fps: number): number {
  switch (t) {
    case "fade":
      return Math.round(fps * 0.5);
    case "slash":
    case "wipe":
      return Math.round(fps * 0.35);
    case "whip":
    case "zoom":
      return Math.round(fps * 0.3);
    default:
      return 0; // cut, flash
  }
}

/** Integer frame layout shared by the composition and its metadata, so they always agree. */
export function layout(tl: Timeline): { shots: ShotLayout[]; total: number } {
  const fps = tl.fps;
  let from = 0;
  const shots = tl.shots.map((shot, i) => {
    const frames = Math.max(1, Math.round(shot.duration * fps));
    const prevFrames = i > 0 ? Math.max(1, Math.round(tl.shots[i - 1]!.duration * fps)) : 0;
    const lead = i === 0 ? 0 : Math.min(transitionFrames(shot.transition, fps), Math.floor(prevFrames / 2));
    const speech = shot.speech ?? (shot.audio ? Math.max(0, shot.duration - 0.45) : 0);
    const l: ShotLayout = { shot, from, frames, lead, speechFrames: Math.round(speech * fps) };
    from += frames;
    return l;
  });
  return { shots, total: Math.max(1, from) };
}
