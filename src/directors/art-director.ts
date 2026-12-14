import { z } from "zod";
import type { DeepInfra } from "../providers/deepinfra.js";
import { StyleSchema, type StoryBible, type Style } from "../types.js";
import { getArtStyle } from "../styles.js";

function system(artStyleId: string) {
  const a = getArtStyle(artStyleId);
  const modes = a.colorModes.map((m) =>
    m === "monochrome" ? `- "monochrome": black and white.` : m === "monochrome+accent" ? `- "monochrome+accent": black and white with ONE accent colour (give accentColor), used sparingly.` : `- "color": full colour.`,
  );
  return `You are the art director of a studio that makes narrated ${a.medium}s.
${a.direction}

Decide one coherent visual specification: line work, shading, lighting, atmosphere and colour mode. The same specification is used by generation and QA, so never mix incompatible techniques or put a required technique into the avoid list. The chosen family is fixed; a producer hint refines it (use the Custom family for a different medium). For full-colour manga, cel shading and soft gradients are valid; screentones are optional. For custom media, describe the actual rendering method even if there is no drawn line work. Allowed colour modes for this style:
${modes.join("\n")}

promptPrefix is prepended to every image prompt for the whole film. Make it a dense, comma-separated
style description (40-70 words)${a.lead ? ` that starts with "${a.lead}," ` : " "}and keeps every image consistent.
Never name real artists, studios or existing franchises.

JSON shape:
{"name":string,"colorMode":"monochrome"|"monochrome+accent"|"color","accentColor"?:string,"lineWork":string,
 "shading":string,"lighting":string,"atmosphere":string,"promptPrefix":string,"avoid":string}`;
}

export async function directArt(di: DeepInfra, bible: StoryBible, hint: string | null, artStyleId = "manga"): Promise<Style> {
  const a = getArtStyle(artStyleId);
  const user = [
    `ART STYLE: ${a.label}`,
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
  // Require the director to specify the actual technique instead of inheriting manga defaults.
  const schema = StyleSchema.extend({ lineWork: z.string().min(1), shading: z.string().min(1), lighting: z.string().min(1), avoid: z.string().default("") });
  const style = await di.chatJSON(system(a.id), user, schema, { temperature: 0.7, label: "art direction" });
  if (!a.colorModes.includes(style.colorMode)) style.colorMode = a.colorModes[0]!;
  if (a.lead && !style.promptPrefix.toLowerCase().startsWith(a.lead.split(",")[0]!.toLowerCase())) style.promptPrefix = `${a.lead}, ${style.promptPrefix}`;
  if (a.id === "custom" && hint && !style.promptPrefix.toLowerCase().includes(hint.toLowerCase().slice(0, 20))) style.promptPrefix = `${hint}, ${style.promptPrefix}`;
  style.avoid = [a.avoid, style.avoid].filter(Boolean).join(", ");
  return { ...style, artStyle: a.id };
}
