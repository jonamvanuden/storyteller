import { z } from "zod";

/** Phase 1 — story analyst output. Single source of truth for the production. */
export const StoryBibleSchema = z.object({
  title: z.string(),
  logline: z.string().default(""),
  genre: z.string().default(""),
  setting: z.string().default(""),
  tone: z.string().default(""),
  themes: z.array(z.string()).default([]),
  narrator: z
    .object({
      persona: z.string().default("calm, cinematic storyteller"),
      gender: z.enum(["male", "female", "neutral"]).default("male"),
    })
    .default({}),
  characters: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        role: z.string().default(""),
        age: z.union([z.number(), z.string()]).optional(),
        personality: z.string().default(""),
        appearance: z.string().describe("hair, eyes, build, distinguishing features"),
        outfit: z.string().default(""),
      }),
    )
    .default([]),
  locations: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
      }),
    )
    .default([]),
  emotionalArc: z.array(z.string()).default([]),
});
export type StoryBible = z.infer<typeof StoryBibleSchema>;

/** Phase 2 — art director output (style.json). */
export const StyleSchema = z.object({
  name: z.string(),
  colorMode: z.enum(["monochrome", "monochrome+accent", "color"]).default("monochrome"),
  accentColor: z.string().optional(),
  lineWork: z.string().default("bold confident ink lines"),
  shading: z.string().default("screentone shading, hatching"),
  lighting: z.string().default("high contrast"),
  atmosphere: z.string().default(""),
  /** Prepended to every image prompt. */
  promptPrefix: z.string(),
  /** Things to avoid, appended as "Avoid: ..." */
  avoid: z.string().default("photorealism, 3d render, text, speech bubbles, watermark, signature"),
  /** Art style id (see styles.ts). */
  artStyle: z.string().optional(),
});
export type Style = z.infer<typeof StyleSchema>;

export const CAMERA_PRESETS = [
  "static",
  "drift",
  "slowPushIn",
  "slowPullOut",
  "panLeft",
  "panRight",
  "panUp",
  "panDown",
  "impactZoom",
  "crashZoom",
  "dutchTilt",
  "shake",
] as const;
export type CameraPreset = (typeof CAMERA_PRESETS)[number];

export const SHOT_TYPES = [
  "establishing",
  "wide",
  "medium",
  "closeup",
  "extremeCloseup",
  "insert",
  "overShoulder",
  "lowAngle",
  "highAngle",
] as const;

export const EFFECTS = [
  "grain",
  "halftone",
  "vignette",
  "flash",
  "shake",
  "flashback",
  "speedLines",
  "actionLines",
  "rain",
  "dust",
  "glitch",
] as const;
export type Effect = (typeof EFFECTS)[number];

export const TRANSITIONS = ["cut", "fade", "flash", "slash", "wipe", "whip", "zoom"] as const;
export type Transition = (typeof TRANSITIONS)[number];

/** Retention structure: every shot plays a role in an open/close loop chain. */
export const LOOP_ROLES = ["hook", "open", "closeOpen", "close", "cliffhanger", "beat"] as const;
export type LoopRole = (typeof LOOP_ROLES)[number];

/** Phase 4 — storyboard director output. One narrator, no character dialogue. */
export const ShotSchema = z.object({
  id: z.string(),
  /** Verbatim narration for this shot; empty string for a silent beat. */
  narration: z.string().default(""),
  /** What the panel shows. */
  visual: z.string(),
  /** Camera angle and which way each character faces, e.g. "low angle from behind her left shoulder, she faces the screen". */
  angle: z.string().catch("").default(""),
  /** Body language: pose, hands, gesture and a specific facial expression, e.g. "lunges forward, fist slammed on the desk, jaw clenched". */
  acting: z.string().catch("").default(""),
  characters: z.array(z.string()).default([]),
  location: z.string().optional(),
  shotType: z.enum(SHOT_TYPES).catch("medium"),
  camera: z.enum(CAMERA_PRESETS).catch("slowPushIn"),
  mood: z.string().default(""),
  effects: z.array(z.enum(EFFECTS).catch("grain")).default([]),
  transition: z.enum(TRANSITIONS).catch("cut"),
  /** Minimum on-screen seconds (silent beats use this as their duration). */
  minDuration: z.number().min(0.5).max(20).catch(2.5).default(2.5),
  /** Role in the open/close loop chain. */
  loop: z.enum(LOOP_ROLES).catch("beat").default("beat"),
  /** The question this shot raises or answers, in a few words. */
  question: z.string().catch("").default(""),
  /** Shot 1 only: the hook question shown as big on-screen text from frame 0 (2-6 words). */
  hookText: z.string().catch("").default(""),
});
export type Shot = z.infer<typeof ShotSchema>;

export const StoryboardSchema = z.object({ shots: z.array(ShotSchema).min(1) });
export type Storyboard = z.infer<typeof StoryboardSchema>;

export interface CharacterAsset {
  id: string;
  name: string;
  /** Visual description reused in every prompt featuring this character. */
  prompt: string;
  master: string; // relative path inside project
}

export interface LocationAsset {
  id: string;
  name: string;
  prompt: string;
  reference: string;
}

export interface Cast {
  characters: CharacterAsset[];
}
export interface World {
  locations: LocationAsset[];
}

export interface NarrationClip {
  shotId: string;
  file: string | null;
  duration: number;
}

export interface TimelineShot {
  id: string;
  start: number;
  duration: number;
  image: string;
  audio: string | null;
  camera: CameraPreset;
  effects: Effect[];
  transition: Transition;
  caption: string;
  /** Seconds of narration inside the shot (for caption word timing). */
  speech: number;
  shotType: string;
  loop?: LoopRole;
  /** "Add animations": an image-to-video clip of this panel (frame 0 = the panel) that plays from the shot's start. */
  video?: string;
  /** Length of that clip in seconds. */
  videoSeconds?: number;
  /** The clip's last frame: held after the clip ends, so the picture doesn't jump back to the panel. */
  hold?: string;
}

export interface Timeline {
  projectId: string;
  fps: number;
  width: number;
  height: number;
  duration: number;
  shots: TimelineShot[];
  music: string | null;
  title?: string;
  /** Legacy storyboard hook metadata; not rendered as a separate overlay. */
  hook?: string;
  /** The film's first narration sentence, shown big at the top of shot 1 from frame 0 (instead of the story title). */
  opener?: string;
  /** Art style id: drives caption look, texture and motion in the renderer. */
  artStyle?: string;
  /** Visual mode for the renderer's overlays. */
  colorMode?: "monochrome" | "monochrome+accent" | "color";
  accentColor?: string;
}
