import { promises as fs } from "node:fs";
import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { panelPrompt } from "../prompts.js";
import { composeReferenceSheet } from "../engine/ffmpeg.js";
import type { Cast, Shot, Style, World } from "../types.js";

/**
 * Draws one story panel. When the shot has characters (or a location) and an edit model is configured,
 * their master references are stacked into a model sheet and the panel is generated from it, so faces
 * and outfits stay consistent. Falls back to plain text-to-image if the edit call fails.
 */
export async function drawPanel(
  di: DeepInfra,
  project: Project,
  shot: Shot,
  style: Style,
  cast: Cast,
  world: World,
  cfg: StorytellerConfig,
  log: (m: string) => void,
): Promise<string> {
  const rel = `shots/${shot.id}.png`;
  const chars = shot.characters
    .map((id) => cast.characters.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
  const loc = world.locations.find((l) => l.id === shot.location);

  const refs = [...chars.map((c) => project.p(c.master)), ...(loc && chars.length ? [project.p(loc.reference)] : [])];
  if (cfg.editModel && chars.length > 0) {
    try {
      const sheetRel = `shots/.refs/${shot.id}.png`;
      await fs.mkdir(project.p("shots/.refs"), { recursive: true });
      await composeReferenceSheet(refs, project.p(sheetRel));
      const sheet = await fs.readFile(project.p(sheetRel));
      const img = await di.editImage(sheet, panelPrompt(style, shot, chars, loc, true), cfg.imageSize);
      await project.write(rel, img);
      return rel;
    } catch (e) {
      log(`  ⚠ ${shot.id}: reference edit failed (${(e as Error).message.slice(0, 120)}), using text-to-image`);
    }
  }
  await project.write(rel, await di.generateImage(panelPrompt(style, shot, chars, loc, false), cfg.imageSize));
  return rel;
}
