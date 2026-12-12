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

export function panelPrompt(
  style: Style,
  shot: Shot,
  chars: CharacterAsset[],
  loc: LocationAsset | undefined,
  withReference: boolean,
) {
  const parts = [
    styleClause(style),
    `${SHOT_WORDS[shot.shotType]}`,
    shot.visual,
    shot.mood ? `mood: ${shot.mood}` : "",
    shot.effects.includes("flashback") ? "soft hazy flashback, lighter screentones, faded edges" : "",
    chars.length ? `featuring ${chars.map((c) => c.prompt).join("; ")}` : "no people unless described",
    loc ? `setting: ${loc.prompt}` : "",
  ];
  const body = parts.filter(Boolean).join(". ");
  if (!withReference) return `${body}. Avoid: ${style.avoid}.`;
  const order = [...chars.map((c) => c.name), ...(loc ? [`the ${loc.name}`] : [])];
  return `The reference image is a model sheet showing, left to right: ${order.join(", ")}. Keep their faces, hair, outfits and the art style exactly consistent with the sheet, but draw a completely NEW single manga panel (do not copy the sheet layout): ${body}. Avoid: ${style.avoid}.`;
}
