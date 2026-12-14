import type { CharacterAsset, LocationAsset, Shot, StoryBible, Style } from "./types.js";
import { getArtStyle } from "./styles.js";

const SHOT_WORDS: Record<Shot["shotType"], string> = {
  establishing: "wide establishing shot",
  wide: "wide shot",
  medium: "medium shot",
  closeup: "close-up",
  extremeCloseup: "extreme close-up",
  insert: "insert detail shot",
  overShoulder: "over-the-shoulder shot",
  lowAngle: "dramatic low-angle shot",
  highAngle: "high-angle shot",
};

export function colorClause(style: Style) {
  if (style.colorMode === "monochrome") return "black and white, monochrome";
  if (style.colorMode === "monochrome+accent")
    return `black and white with selective ${style.accentColor ?? "red"} accent color only`;
  return "full color";
}

/**
 * FLUX.2 Klein has no negative prompt: every word in the prompt pulls the image towards it. "manga panel",
 * "comic page" or "no panel borders" all make it draw comic pages, so the style text is cleaned of panel words
 * and the prompts say what to draw instead of what not to draw.
 */
export function withoutPanelWords(text: string) {
  return text
    .replace(/\b(manga|comic|anime|graphic[- ]novel|webtoon)[- ](panels?|pages?|strips?|spreads?)\b/gi, "$1 illustration")
    .replace(/\b(multiple |multi[- ])?(panels?|page layouts?|gutters?|split[- ]screens?|speech bubbles?)\b/gi, "")
    .replace(/\s+,/g, ",")
    .replace(/,(\s*,)+/g, ",")
    .replace(/^[\s,]+|[\s,]+$/g, "")
    .replace(/\s{2,}/g, " ");
}

export function styleClause(style: Style) {
  return withoutPanelWords([style.promptPrefix, colorClause(style), style.lineWork, style.shading, style.lighting].filter(Boolean).join(", "));
}

/** The same saved visual specification drives generation and every art review. */
export function filmStyleContract(style: Style): string {
  const art = getArtStyle(style.artStyle);
  return [
    "SELECTED STYLE FAMILY: " + art.label + ". " + art.qaRule,
    "FILM VISUAL SPECIFICATION (authoritative for the exact rendering technique): " + styleClause(style),
    "Colour treatment: " + colorClause(style),
    style.avoid ? "Film-specific exclusions: " + style.avoid : "",
    "Judge against this exact film specification within the selected style family, not a preferred default technique. " +
      "The preset examples are not extra mandatory techniques. Explicit film-specific line work, shading, lighting and palette take priority over preset defaults. " +
      "Do not reject intentional stylization or require realistic anatomy when the style uses deliberately simplified or exaggerated forms; reject unintended malformed forms. " +
      "Only use reference images for compatible style and character/location continuity. If a reference contradicts the film specification, the film specification wins. " +
      "Use style_mismatch or photorealistic only for an actual conflict with the selected medium or film specification, never for a technique explicitly requested here.",
  ].filter(Boolean).join("\n");
}

/** The style's "avoid" list without panel words (naming them would draw them). */
function avoidClause(style: Style) {
  const a = withoutPanelWords(style.avoid ?? "");
  return a ? ` Avoid: ${a}.` : "";
}

export function characterPrompt(c: StoryBible["characters"][number]) {
  const age = c.age !== undefined && c.age !== "" ? `${c.age} years old, ` : "";
  return `${c.name}: ${age}${c.appearance}${c.outfit ? `, wearing ${c.outfit}` : ""}`;
}

/** The character's own description mentions injuries, so the portrait may show them. */
const HURT = /\b(blood\w*|wound\w*|injur\w*|scar\w*|bruis\w*|bandage\w*|burn(ed|t|s)?|cut on|gash\w*|bleeding|stitches|black eye)\b/i;

/**
 * A horror or noir style ("gritty", "psychological horror") makes Klein add blood and wounds to a plain portrait,
 * and every panel of that character then copies them. The reference shows the character clean and calm.
 */
export function cleanPortraitClause(c: StoryBible["characters"][number]) {
  return HURT.test(`${c.appearance} ${c.outfit ?? ""}`) ? "" : " Clean and unhurt: clean skin, clean clothes, calm neutral face, a plain character design sheet look.";
}

export function masterPortraitPrompt(style: Style, c: StoryBible["characters"][number], fix?: string) {
  return `${styleClause(style)}. Character reference portrait: one single full-frame illustration of one person alone, front-facing upper body, neutral expression, plain white background, clear readable design. ${characterPrompt(c)}.${cleanPortraitClause(c)}${fix ? ` IMPORTANT: ${fix}` : ""}${avoidClause(style)}`;
}

export function locationPrompt(style: Style, l: StoryBible["locations"][number], fix?: string) {
  return `${styleClause(style)}. Background art: one single full-frame illustration of an empty, deserted place, wide establishing view, nobody in sight. ${l.name}: ${l.description}.${fix ? ` IMPORTANT: ${fix}` : ""}${avoidClause(style)}`;
}

/** Every story panel is one image, never a comic page (said positively: Klein draws whatever is named). */
export const SINGLE_PANEL = "one single full-bleed illustration filling the entire frame edge to edge, one continuous scene seen through one camera";

/** Added to the prompt after the art check saw a comic page. */
export const ONE_IMAGE_FIX = "Exactly ONE single full-frame picture of one continuous moment, edge to edge.";

/**
 * The first panel is the thumbnail and the first second of the film: it has to stop the scroll.
 * Every attention trick goes into it, in the film's own art style.
 */
export function hookClause(style: Style) {
  const accent = style.colorMode === "monochrome+accent" && style.accentColor ? `, the ${style.accentColor} accent used ONLY on that focal point` : "";
  return [
    "SCROLL-STOPPING OPENING IMAGE",
    "it shows at a glance what this story is about: the specific extraordinary claim or central conflict, unmistakable visible evidence of the premise, not merely its setting",
    `one bold focal point that reads instantly even at phone-thumbnail size${accent}`,
    "a face or figure at the most expressive moment appropriate to the story (wonder, delight, shock, fear, awe)",
    "a distinctive visible cause of the mystery that belongs to this exact story, the most arresting instant of the central conflict",
    "strong focal separation using contrast, lighting, colour or shapes appropriate to the specified film style",
    "bold camera composition suited to the scene and film style",
    "guide the eye toward the main subject using the visual language of the specified medium",
    "eyes looking straight at the viewer or locked on something off-frame",
    "the top fifth of the frame dark and calm, clear space for the first narration sentence",
  ].join(", ");
}

/** Characters are actors in a scene, not models posing: Klein otherwise copies the front-facing reference portrait. */
export const DYNAMIC_POSE =
  "dynamic expressive acting: the body caught mid-motion with a clear gesture, strong emotion on the face, the character looks at something in the scene and not at the viewer unless described, an asymmetric off-centre composition with depth";

/** Klein garbles letters; screens and signs read as light and shapes instead. */
export const NO_TEXT = "no readable text, letters or numbers anywhere: screens and signs show abstract glowing glyphs and shapes";

/** The references are front-facing portraits: use them for who the character is, never for how they stand. */
export const REF_IDENTITY_ONLY =
  "Use the references only for identity (face, hair, outfit), never for pose, camera angle, facing direction or expression: those come from the scene below";

export type PanelMode = "sheet" | "single-ref" | "style-ref" | "text";

export function panelPrompt(
  style: Style,
  shot: Shot,
  chars: CharacterAsset[],
  loc: LocationAsset | undefined,
  mode: PanelMode | boolean,
  fix?: string,
  /** References sent as separate images (image 1, image 2, ...) instead of one glued sheet. */
  refs: { separate?: boolean; withLocation?: boolean; reframe?: boolean } = {},
) {
  const m: PanelMode = mode === true ? "sheet" : mode === false ? "text" : mode;
  const parts = [
    styleClause(style),
    refs.reframe ? "" : `${SHOT_WORDS[shot.shotType]}`,
    shot.angle ? `camera: ${withoutPanelWords(shot.angle)}` : "",
    shot.loop === "hook" || shot.id === "shot_001" ? hookClause(style) : "",
    withoutPanelWords(shot.visual),
    shot.acting ? `acting: ${withoutPanelWords(shot.acting)}` : "",
    chars.length && !refs.reframe && !(shot.loop === "hook" || shot.id === "shot_001") ? DYNAMIC_POSE : "",
    shot.mood ? `mood: ${shot.mood}` : "",
    shot.effects.includes("flashback") ? "a memory scene, subtly distinct lighting or palette within the film’s chosen style" : "",
    chars.length ? `featuring ${chars.map((c) => c.prompt).join("; ")}` : "no people unless described",
    loc ? `setting: ${loc.prompt}` : "",
    SINGLE_PANEL,
    NO_TEXT,
    fix ? `IMPORTANT: ${fix}` : "",
  ];
  const body = parts.filter(Boolean).join(". ");
  const avoid = avoidClause(style).trim();
  if (m === "text") return `${body}. ${avoid}`;
  if (m === "style-ref")
    return `Use the reference image ONLY for compatible visual style (rendering technique, shapes and colour treatment). The film style below takes priority if the reference differs. Do not copy its content or composition. Draw this new scene in the specified film style: ${body}. ${avoid}`;
  if (m === "sheet" && refs.separate) {
    const names = chars.map((c, i) => `image ${i + 1} is ${c.name}`);
    const locLine = refs.withLocation && loc ? `image ${chars.length + 1} is the ${loc.name} (use it for the setting and the light, not as a layout)` : "";
    const intro = `Reference images: ${[...names, locLine].filter(Boolean).join("; ")}. Keep ${chars.length > 1 ? "each character's" : `${chars[0]?.name ?? "the character"}'s`} face, hair and outfit as in ${chars.length > 1 ? "their image" : "image 1"}; follow the film style below${chars.length > 1 ? ", and draw each character only once" : ""}. ${REF_IDENTITY_ONLY}`;
    return `${intro}. Draw a completely NEW single full-frame picture in that art style: ${body}. ${avoid}`;
  }
  const order = m === "single-ref" ? chars.slice(0, 1).map((c) => c.name) : [...chars.map((c) => c.name), ...(loc ? [`the ${loc.name}`] : [])];
  const intro =
    order.length === 1
      ? `The reference image shows ${order[0]}. Keep their face, hair and outfit consistent with it; follow the film style below`
      : `The reference image is a model sheet showing, left to right: ${order.join(", ")}. Keep their faces, hair and outfits consistent with the sheet, draw each character only once, and follow the film style below`;
  return `${intro}, but draw a completely NEW single full-frame picture in the specified film style (do not copy the reference layout). ${REF_IDENTITY_ONLY}: ${body}. ${avoid}`;
}
