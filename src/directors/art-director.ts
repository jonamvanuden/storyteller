import type { DeepInfra } from "../providers/deepinfra.js";
import { StyleSchema, type StoryBible, type Style } from "../types.js";

const SYSTEM = `You are the art director of a manga film studio. Every film is drawn as MANGA: ink line art, screentones,
manga panel composition, expressive faces. You choose the specific manga look that fits this story
(e.g. gritty seinen noir, delicate shoujo, cyberpunk manga, horror manga with heavy blacks).

Decide line work, shading, lighting, atmosphere and color mode:
- "monochrome": classic black and white manga.
- "monochrome+accent": black and white with ONE accent color (give accentColor), used sparingly.
- "color": full-color manga/anime illustration (only if the story clearly benefits).

promptPrefix is prepended to every image prompt for the whole film. Make it a dense, comma-separated
style description (40-70 words) that starts with "manga panel," and keeps every image consistent.
Never name real artists, studios or existing franchises.

JSON shape:
{"name":string,"colorMode":"monochrome"|"monochrome+accent"|"color","accentColor"?:string,"lineWork":string,
 "shading":string,"lighting":string,"atmosphere":string,"promptPrefix":string,"avoid":string}`;

export async function directArt(di: DeepInfra, bible: StoryBible, hint: string | null): Promise<Style> {
  const user = [
    `TITLE: ${bible.title}`,
    `GENRE: ${bible.genre}`,
    `SETTING: ${bible.setting}`,
    `TONE: ${bible.tone}`,
    `THEMES: ${bible.themes.join(", ")}`,
    `EMOTIONAL ARC: ${bible.emotionalArc.join(" → ")}`,
    hint ? `THE PRODUCER REQUIRES THIS LOOK: ${hint}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const style = await di.chatJSON(SYSTEM, user, StyleSchema, { temperature: 0.7 });
  if (!/manga/i.test(style.promptPrefix)) style.promptPrefix = `manga panel, ${style.promptPrefix}`;
  return style;
}
