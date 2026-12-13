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

export function styleClause(style: Style) {
  return [style.promptPrefix, colorClause(style), style.lineWork, style.shading, style.lighting].filter(Boolean).join(", ");
}

export function characterPrompt(c: StoryBible["characters"][number]) {
  const age = c.age !== undefined && c.age !== "" ? `${c.age} years old, ` : "";
  return `${c.name}: ${age}${c.appearance}${c.outfit ? `, wearing ${c.outfit}` : ""}`;
}

export function masterPortraitPrompt(style: Style, c: StoryBible["characters"][number]) {
  return `${styleClause(style)}. Character reference portrait, front-facing upper body, neutral expression, plain white background, single character, clear readable design. ${characterPrompt(c)}. Avoid: ${style.avoid}, multiple people.`;
}

export function locationPrompt(style: Style, l: StoryBible["locations"][number]) {
  return `${styleClause(style)}. Background art, wide environment establishing view, no people. ${l.name}: ${l.description}. Avoid: ${style.avoid}, characters.`;
}

/** Every story panel is one image, never a comic page. */
export const SINGLE_PANEL = "one single full-bleed illustration filling the whole frame, one continuous scene, no panel borders, no comic page layout, no gutters, no split screen, no inset panels";

/**
 * The first panel is the thumbnail and the first second of the film: it has to stop the scroll.
 * Every attention trick goes into it, in the film's own art style.
 */
export function hookClause(style: Style) {
  const accent = style.accentColor ? `, the ${style.accentColor} accent used ONLY on that focal point` : "";
  return [
    "SCROLL-STOPPING OPENING PANEL",
    `one bold focal point that reads instantly even at phone-thumbnail size${accent}`,
    "a face or eyes in intense close-up, or a figure frozen at the peak of action, emotion at its maximum (shock, fear, fury, awe)",
    "something visibly wrong or mysterious that raises an urgent question: a half-hidden face, a shadow that should not be there, an object out of place",
    "extreme contrast with deep blacks against bright highlights and a hard rim light",
    "aggressive camera angle (dutch tilt, worm's-eye or overhead), strong diagonal composition",
    "radiating focus lines and motion lines drawn behind the subject, pulling the eye to the centre",
    "eyes looking straight at the viewer or locked on something off-frame",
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
) {
  const m: PanelMode = mode === true ? "sheet" : mode === false ? "text" : mode;
  const parts = [
    styleClause(style),
    `${SHOT_WORDS[shot.shotType]}`,
    shot.loop === "hook" || shot.id === "shot_001" ? hookClause(style) : "",
    shot.visual,
    shot.mood ? `mood: ${shot.mood}` : "",
    shot.effects.includes("flashback") ? "soft hazy flashback, lighter screentones, faded edges" : "",
    chars.length ? `featuring ${chars.map((c) => c.prompt).join("; ")}` : "no people unless described",
    loc ? `setting: ${loc.prompt}` : "",
    SINGLE_PANEL,
    fix ? `IMPORTANT: ${fix}` : "",
  ];
  const body = parts.filter(Boolean).join(". ");
  const avoid = `Avoid: ${style.avoid}, multiple panels, page layout, white borders.`;
  if (m === "text") return `${body}. ${avoid}`;
  if (m === "style-ref")
    return `Use the reference image ONLY for its art style (line work, inking, screentones, colour treatment). Do not copy its content or composition. Draw this new scene in exactly that style: ${body}. ${avoid}`;
  const order = m === "single-ref" ? chars.slice(0, 1).map((c) => c.name) : [...chars.map((c) => c.name), ...(loc ? [`the ${loc.name}`] : [])];
  const intro =
    order.length === 1
      ? `The reference image shows ${order[0]}. Keep their face, hair, outfit and the art style exactly consistent with it`
      : `The reference image is a model sheet showing, left to right: ${order.join(", ")}. Keep their faces, hair, outfits and the art style exactly consistent with the sheet, and draw each character only once`;
  return `${intro}, but draw a completely NEW single panel in the same art style (do not copy the reference layout): ${body}. ${avoid}`;
}
