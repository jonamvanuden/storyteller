import type { Phase } from "../types.js";
import { filmPhase, openerPhase } from "./film.js";
import { scriptPhase } from "./script.js";

export { brainstormIdeas, GENRES } from "./ideas.js";
export { writeScript, scriptPhase } from "./script.js";
export { filmPhase, openerPhase, production } from "./film.js";

/**
 * The batch, in order. Each phase finishes for every short before the next one starts. To change a step,
 * swap its entry here (or skip / tune it per batch in batch.json → phases.<id>). The render is the
 * normal Remotion render, untouched.
 */
export function defaultPhases(): Phase[] {
  return [
    scriptPhase,
    filmPhase("story", "story bible + style", "style", "style.json", "llm", 8),
    filmPhase("storyboard", "storyboards (hook first)", "storyboard", "storyboard.json", "llm", 8),
    filmPhase("cast", "portraits + backgrounds", "world", "world.json", "gpu", 2),
    openerPhase,
    filmPhase("panels", "all panels + art check", "panels", "shots/.done", "gpu", 2),
    filmPhase("narrate", "all narration", "narrate", "narration.json", "voice", 4),
    filmPhase("music", "all scores", "music", "music.json", "music", 2),
    filmPhase("render", "render the MP4s", "render", "renders/film.mp4", "cpu", 1),
  ];
}
