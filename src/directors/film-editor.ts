import type { StorytellerConfig } from "../config.js";
import { getArtStyle } from "../styles.js";
import { firstSentence } from "./script-doctor.js";
export { captionAfterOpener } from "../remotion/opener.js";
import type { AnimationClip } from "./animator.js";
import type { CameraPreset, Effect, NarrationClip, Shot, StoryBible, Storyboard, Style, Timeline, Transition } from "../types.js";

/** Pause after narration so lines can land before the cut. */
export const TAIL_PAD = 0.45;

export interface EditContext {
  bible?: StoryBible | null;
  style?: Style | null;
  script?: string;
  /** "Add animations": the clips made for this film (shots/anim). */
  animations?: AnimationClip[];
}

/**
 * Builds the master timeline from the storyboard and the REAL narration durations
 * (never estimated dialogue lengths). Runs the dynamic editing pass first.
 */
export function editTimeline(
  projectId: string,
  board: Storyboard,
  clips: NarrationClip[],
  cfg: StorytellerConfig,
  ctx: EditContext = {},
): Timeline {
  const shotsIn = dynamize(board.shots, ctx);
  let t = 0;
  const shots = shotsIn.map((s) => {
    const clip = clips.find((c) => c.shotId === s.id);
    const speech = clip?.file ? clip.duration : 0;
    const anim = ctx.animations?.find((a) => a.shotId === s.id);
    // an animated shot lasts at least as long as its clip, so the whole insert plays
    const duration = round(Math.max(s.minDuration, speech ? speech + TAIL_PAD : 0, anim?.seconds ?? 0));
    const shot: Timeline["shots"][number] = {
      id: s.id,
      start: round(t),
      duration,
      image: `shots/${s.id}.png`,
      audio: clip?.file ?? null,
      camera: s.camera,
      effects: s.effects,
      transition: s.transition,
      caption: s.narration,
      speech: round(speech),
      shotType: s.shotType,
      loop: s.loop,
      ...(anim ? { video: anim.file, videoSeconds: round(anim.seconds), hold: anim.hold } : {}),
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
    music: null,
    title: ctx.bible?.title,
    hook: hookLine(board.shots[0]),
    opener: openerLine(board.shots[0]),
    artStyle: getArtStyle(ctx.style?.artStyle).id,
    colorMode: ctx.style?.colorMode,
    accentColor: ctx.style?.accentColor,
  };
}

/**
 * The first thing a scroller reads: the opening narration sentence (the hook), not the story's title.
 * Undefined when shot 1 is silent.
 */
export function openerLine(first: Shot | undefined): string | undefined {
  const n = (first?.narration ?? "").replace(/\s+/g, " ").trim();
  return n ? firstSentence(n) : undefined;
}

/** The first shot's on-screen question: the director's hookText, else its loop question; at most 8 words. */
export function hookLine(first: Shot | undefined): string | undefined {
  const raw = (first?.hookText || first?.question || "").replace(/\s+/g, " ").trim();
  if (!raw) return undefined;
  const words = raw.split(" ");
  return (words.length > 8 ? words.slice(0, 8).join(" ") + "…" : raw).toUpperCase();
}

const MOVES_BY_TYPE: Record<string, CameraPreset[]> = {
  establishing: ["slowPullOut", "panRight", "panDown", "panLeft"],
  wide: ["panRight", "slowPullOut", "panLeft", "drift"],
  medium: ["slowPushIn", "dutchTilt", "panLeft", "slowPullOut"],
  closeup: ["slowPushIn", "dutchTilt", "drift"],
  extremeCloseup: ["slowPushIn", "drift", "crashZoom"],
  insert: ["slowPushIn", "panUp", "crashZoom"],
  overShoulder: ["panRight", "slowPushIn"],
  lowAngle: ["panUp", "slowPushIn", "dutchTilt"],
  highAngle: ["panDown", "slowPullOut"],
};

const SHOCK = /shock|terror|horror|panic|reveal|twist|scream|explo|crash|sudden|impact|fear|dread|realiz|realis|gasp/i;
const MEMORY = /memor|flashback|years ago|remember|nostalg|childhood/i;

/**
 * Deterministic "editor" pass: the LLM tends to play it safe (lots of static, no effects).
 * Guarantees motion on narrated shots, varies cameras and transitions, adds manga texture
 * and story atmosphere. Only overrides "static" on narrated shots and plain "cut"s.
 */
export function dynamize(shots: Shot[], ctx: EditContext = {}): Shot[] {
  const text = `${ctx.script ?? ""} ${ctx.bible?.setting ?? ""} ${ctx.bible?.locations.map((l) => l.description).join(" ") ?? ""}`;
  const ambience: Effect | null = /\brain|storm|drizzle|downpour|monsoon/i.test(text)
    ? "rain"
    : /\bdust|desert|\bash\b|smoke|ruins?\b/i.test(text)
      ? "dust"
      : null;
  const art = getArtStyle(ctx.style?.artStyle);
  const halftone = art.texture.halftone && (art.id !== "manga" || (ctx.style?.colorMode ?? "monochrome") !== "color");
  let staticUsed = false;
  const out: Shot[] = [];

  shots.forEach((orig, i) => {
    const s: Shot = { ...orig, effects: [...orig.effects] };
    const mood = `${s.mood} ${s.visual} ${s.narration}`;
    const prev = out[i - 1];
    const silent = !s.narration.trim();

    // 0. loop roles drive the camera: hooks grab, reveals pull back, cliffhangers creep in and hold
    if (s.loop === "hook" && ["static", "drift", "slowPullOut"].includes(s.camera)) s.camera = s.shotType === "establishing" ? "slowPushIn" : "crashZoom";
    if ((s.loop === "close" || s.loop === "closeOpen") && s.camera === "static") s.camera = "slowPullOut";
    if (s.loop === "close" && !SHOCK.test(mood) && s.transition === "cut") s.transition = "flash";
    if (s.loop === "cliffhanger") {
      if (!["slowPushIn", "crashZoom", "dutchTilt"].includes(s.camera)) s.camera = "slowPushIn";
      s.minDuration = Math.max(s.minDuration, 2.5);
      if (!s.effects.includes("vignette")) s.effects.push("vignette");
    }

    // 1. camera: motion on every narrated shot, at most one static hold, no repeats
    if (s.camera === "static" && (!silent || staticUsed)) s.camera = pickMove(s, i, prev?.camera);
    if (s.camera === "static") staticUsed = true;
    if (prev && s.camera === prev.camera) s.camera = pickMove(s, i + 1, prev.camera);
    if (SHOCK.test(mood) && !["impactZoom", "crashZoom", "shake"].includes(s.camera) && s.shotType !== "establishing") {
      s.camera = s.shotType === "closeup" || s.shotType === "extremeCloseup" ? "crashZoom" : "impactZoom";
      if (!s.effects.includes("speedLines")) s.effects.push("speedLines");
    }

    // 2. effects: manga texture + story atmosphere
    if (MEMORY.test(mood) && !s.effects.includes("flashback")) s.effects.push("flashback");
    if (halftone && !s.effects.includes("halftone")) s.effects.push("halftone");
    if (!halftone) s.effects = s.effects.filter((e) => e !== "halftone");
    if (art.texture.grain > 0 && !s.effects.includes("grain")) s.effects.push("grain");
    if (art.texture.grain === 0) s.effects = s.effects.filter((e) => e !== "grain");
    if (ambience && !s.effects.includes(ambience) && !s.effects.includes("flashback") && s.shotType !== "insert") s.effects.push(ambience);
    if (["closeup", "extremeCloseup"].includes(s.shotType) && !s.effects.includes("vignette")) s.effects.push("vignette");

    // 3. transitions: vary the "cut" default
    // the film opens hard on the first panel: no fade from black, no white flash
    if (i === 0) {
      s.transition = "cut";
      s.effects = s.effects.filter((e) => e !== "flash");
    }
    else if (s.transition === "cut") s.transition = pickTransition(s, i, mood, prev?.transition);
    if (i === shots.length - 1 && s.transition === "cut") s.transition = "fade";

    out.push(s);
  });
  return out;
}

function pickMove(s: Shot, i: number, avoid?: CameraPreset): CameraPreset {
  const options = (MOVES_BY_TYPE[s.shotType] ?? MOVES_BY_TYPE.medium!).filter((m) => m !== avoid);
  return options[i % options.length]!;
}

function pickTransition(s: Shot, i: number, mood: string, prev?: Transition): Transition {
  if (s.effects.includes("flashback")) return "fade";
  if (SHOCK.test(mood)) return "flash";
  if (s.shotType === "insert" || s.shotType === "extremeCloseup") return "zoom";
  if (s.shotType === "establishing") return "wipe";
  const cycle: Transition[] = ["cut", "slash", "cut", "whip", "cut"];
  const t = cycle[i % cycle.length]!;
  return t === prev && t !== "cut" ? "cut" : t;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
