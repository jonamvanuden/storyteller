import type { CharacterAsset, LocationAsset, Shot, StoryBible, Style } from "./types.js";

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
  if (style.colorMode === "monochrome") return "black and white, monochrome ink";
  if (style.colorMode === "monochrome+accent")
    return `black and white ink with selective ${style.accentColor ?? "red"} accent color only`;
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
  const accent = style.accentColor ? `, the ${style.accentColor} accent used ONLY on that focal point` : "";
  return [
    "SCROLL-STOPPING OPENING IMAGE",
    "it shows at a glance what this story is about: the story's central object or situation, unmistakable",
    `one bold focal point that reads instantly even at phone-thumbnail size${accent}`,
    "a face or eyes in intense close-up, or a figure frozen at the peak of action, emotion at its maximum (shock, fear, fury, awe)",
    "something visibly wrong or mysterious that raises an urgent question: a half-hidden face, a shadow that should not be there, an object out of place",
    "extreme contrast with deep blacks against bright highlights and a hard rim light",
    "aggressive camera angle (dutch tilt, worm's-eye or overhead), strong diagonal composition",
    "radiating focus lines and motion lines drawn behind the subject, pulling the eye to the centre",
    "eyes looking straight at the viewer or locked on something off-frame",
    "the top fifth of the frame dark and calm, empty space for a title",
  ].join(", ");
}

export type PanelMode = "sheet" | "single-ref" | "style-ref" | "text";

export function panelPrompt(
  style: Style,
  shot: Shot,
  chars: CharacterAsset[],
  loc: LocationAsset | undefined,
  mode: PanelMode | boolean,
  fix?: string,
  /** References sent as separate images (image 1, image 2, ...) instead of one glued sheet. */
  refs: { separate?: boolean; withLocation?: boolean } = {},
) {
  const m: PanelMode = mode === true ? "sheet" : mode === false ? "text" : mode;
  const parts = [
    styleClause(style),
    `${SHOT_WORDS[shot.shotType]}`,
    shot.loop === "hook" || shot.id === "shot_001" ? hookClause(style) : "",
    withoutPanelWords(shot.visual),
    shot.mood ? `mood: ${shot.mood}` : "",
    shot.effects.includes("flashback") ? "soft hazy flashback, lighter screentones, faded edges" : "",
    chars.length ? `featuring ${chars.map((c) => c.prompt).join("; ")}` : "no people unless described",
    loc ? `setting: ${loc.prompt}` : "",
    SINGLE_PANEL,
    fix ? `IMPORTANT: ${fix}` : "",
  ];
  const body = parts.filter(Boolean).join(". ");
  const avoid = avoidClause(style).trim();
  if (m === "text") return `${body}. ${avoid}`;
  if (m === "style-ref")
    return `Use the reference image ONLY for its art style (line work, inking, screentones, colour treatment). Do not copy its content or composition. Draw this new scene in exactly that style: ${body}. ${avoid}`;
  if (m === "sheet" && refs.separate) {
    const names = chars.map((c, i) => `image ${i + 1} is ${c.name}`);
    const locLine = refs.withLocation && loc ? `image ${chars.length + 1} is the ${loc.name} (use it for the setting and the light, not as a layout)` : "";
    const intro = `Reference images: ${[...names, locLine].filter(Boolean).join("; ")}. Keep ${chars.length > 1 ? "each character's" : `${chars[0]?.name ?? "the character"}'s`} face, hair and outfit and the art style exactly as in ${chars.length > 1 ? "their image" : "image 1"}${chars.length > 1 ? ", and draw each character only once" : ""}`;
    return `${intro}. Draw a completely NEW single full-frame picture in that art style: ${body}. ${avoid}`;
  }
  const order = m === "single-ref" ? chars.slice(0, 1).map((c) => c.name) : [...chars.map((c) => c.name), ...(loc ? [`the ${loc.name}`] : [])];
  const intro =
    order.length === 1
      ? `The reference image shows ${order[0]}. Keep their face, hair, outfit and the art style exactly consistent with it`
      : `The reference image is a model sheet showing, left to right: ${order.join(", ")}. Keep their faces, hair, outfits and the art style exactly consistent with the sheet, and draw each character only once`;
  return `${intro}, but draw a completely NEW single full-frame picture in the same art style (do not copy the reference layout): ${body}. ${avoid}`;
}

// ─── Style presets (storyteller-short): 3 frozen style images go with every drawing ───────────────

/** How the prompt names the style images (always images 1..n, before any content reference). */
export function styleRefsIntro(n: number) {
  const list = n === 1 ? "Image 1 shows" : `Images 1-${n} show`;
  return `${list} this film's ART STYLE ONLY: copy their line work, inking, shading, colour treatment and finish exactly, but NOT their content, characters or composition`;
}

/** A panel drawn from the preset's style images + the character or location in the next slot. */
export function presetPanelPrompt(
  style: Style,
  shot: Shot,
  chars: CharacterAsset[],
  loc: LocationAsset | undefined,
  styleCount: number,
  slot: { kind: "character"; char: CharacterAsset } | { kind: "location"; loc: LocationAsset } | null,
  fix?: string,
) {
  const n = styleCount + 1;
  const slotLine = !slot
    ? ""
    : slot.kind === "character"
      ? ` Image ${n} is ${slot.char.name}: keep their face, hair and outfit exactly as there${chars.length > 1 ? `; ${chars.slice(1).map((c) => c.name).join(" and ")} are described in the text` : ""}.`
      : ` Image ${n} is the ${slot.loc.name}: use it for the setting and the light, not as a layout.`;
  const body = panelPrompt(style, shot, chars, loc, "text", fix);
  return `${styleRefsIntro(styleCount)}.${slotLine} Draw a completely NEW single full-frame picture in exactly that art style: ${body}`;
}

/** A cast portrait or background drawn from the style images alone. */
export function presetReferencePrompt(styleCount: number, prompt: string) {
  return `${styleRefsIntro(styleCount)}. Draw a completely NEW single full-frame picture in exactly that art style: ${prompt}`;
}
