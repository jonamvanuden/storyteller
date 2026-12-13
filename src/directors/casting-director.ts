import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { characterPrompt, locationPrompt, masterPortraitPrompt } from "../prompts.js";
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
): Promise<Cast> {
  const characters = await pool(bible.characters, cfg.panelConcurrency ?? cfg.concurrency, async (c) => {
    const rel = `characters/${c.id}/master.png`;
    if (!project.has(rel)) {
      const draw = (fix?: string) => di.generateImage(masterPortraitPrompt(style, c, fix), "1024x1024", undefined, `portrait ${c.name}`);
      // every panel with this character is drawn from this portrait: check it like a panel
      if (cfg.qa) await drawCheckedReference({ di, project, cfg, style, log, rel, ref: { kind: "portrait", id: c.id, name: c.name, description: characterPrompt(c) } }, draw);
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
): Promise<World> {
  const locations = await pool(bible.locations, cfg.panelConcurrency ?? cfg.concurrency, async (l) => {
    const rel = `locations/${l.id}.png`;
    if (!project.has(rel)) {
      const draw = (fix?: string) => di.generateImage(locationPrompt(style, l, fix), cfg.imageSize, undefined, `background ${l.name}`);
      if (cfg.qa) await drawCheckedReference({ di, project, cfg, style, log, rel, ref: { kind: "location", id: l.id, name: l.name, description: l.description } }, draw);
      else await project.write(rel, await draw());
    }
    return { id: l.id, name: l.name, prompt: `${l.name}, ${l.description}`, reference: rel };
  });
  return { locations };
}
