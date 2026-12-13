import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { characterPrompt, locationPrompt, masterPortraitPrompt, presetReferencePrompt } from "../prompts.js";
import { promises as fs } from "node:fs";
import type { Cast, StoryBible, Style, World } from "../types.js";
import { pool } from "../util.js";
import { drawCheckedReference } from "./reference-check.js";

/** Phase 3 — one master portrait per recurring character, generated before any scene. */
export async function castCharacters(
  di: DeepInfra,
  project: Project,
  bible: StoryBible,
  style: Style,
  cfg: StorytellerConfig,
  log: (m: string) => void,
  styleRefs: string[] = [],
): Promise<Cast> {
  const fromStyle = await styleImages(project, styleRefs, cfg);
  const characters = await pool(bible.characters, cfg.panelConcurrency ?? cfg.concurrency, async (c) => {
    const rel = `characters/${c.id}/master.png`;
    if (!project.has(rel)) {
      const draw = (fix?: string) =>
        fromStyle
          ? di.editImage(fromStyle, presetReferencePrompt(fromStyle.length, masterPortraitPrompt(style, c, fix)), "1024x1024", undefined, `portrait ${c.name} (style×${fromStyle.length})`)
          : di.generateImage(masterPortraitPrompt(style, c, fix), "1024x1024", undefined, `portrait ${c.name}`);
      // every panel with this character is drawn from this portrait: check it like a panel
      if (cfg.qa) await drawCheckedReference({ di, project, cfg, style, log, rel, ref: { kind: "portrait", id: c.id, name: c.name, description: characterPrompt(c) }, styleRefs }, draw);
      else await project.write(rel, await draw());
    }
    return { id: c.id, name: c.name, prompt: characterPrompt(c), master: rel };
  });
  return { characters };
}

/** World builder — one background reference per location. */
export async function buildWorld(
  di: DeepInfra,
  project: Project,
  bible: StoryBible,
  style: Style,
  cfg: StorytellerConfig,
  log: (m: string) => void,
  styleRefs: string[] = [],
): Promise<World> {
  const fromStyle = await styleImages(project, styleRefs, cfg);
  const locations = await pool(bible.locations, cfg.panelConcurrency ?? cfg.concurrency, async (l) => {
    const rel = `locations/${l.id}.png`;
    if (!project.has(rel)) {
      const draw = (fix?: string) =>
        fromStyle
          ? di.editImage(fromStyle, presetReferencePrompt(fromStyle.length, locationPrompt(style, l, fix)), cfg.imageSize, undefined, `background ${l.name} (style×${fromStyle.length})`)
          : di.generateImage(locationPrompt(style, l, fix), cfg.imageSize, undefined, `background ${l.name}`);
      if (cfg.qa) await drawCheckedReference({ di, project, cfg, style, log, rel, ref: { kind: "location", id: l.id, name: l.name, description: l.description }, styleRefs }, draw);
      else await project.write(rel, await draw());
    }
    return { id: l.id, name: l.name, prompt: `${l.name}, ${l.description}`, reference: rel };
  });
  return { locations };
}

/** A style preset's images, read once for the whole stage (null without a preset or an edit model). */
async function styleImages(project: Project, refs: string[], cfg: StorytellerConfig): Promise<Buffer[] | null> {
  if (!refs.length || !cfg.editModel) return null;
  return Promise.all(refs.map((r) => fs.readFile(project.p(r))));
}
