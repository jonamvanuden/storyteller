import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { characterPrompt, locationPrompt, masterPortraitPrompt } from "../prompts.js";
import type { Cast, StoryBible, Style, World } from "../types.js";
import { pool } from "../util.js";

/** Phase 3 — one master portrait per recurring character, generated before any scene. */
export async function castCharacters(
  di: DeepInfra,
  project: Project,
  bible: StoryBible,
  style: Style,
  cfg: StorytellerConfig,
  log: (m: string) => void,
): Promise<Cast> {
  const characters = await pool(bible.characters, cfg.concurrency, async (c) => {
    const rel = `characters/${c.id}/master.png`;
    if (!project.has(rel)) {
      log(`  casting ${c.name}`);
      const img = await di.generateImage(masterPortraitPrompt(style, c), "1024x1024");
      await project.write(rel, img);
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
  const locations = await pool(bible.locations, cfg.concurrency, async (l) => {
    const rel = `locations/${l.id}.png`;
    if (!project.has(rel)) {
      log(`  building ${l.name}`);
      await project.write(rel, await di.generateImage(locationPrompt(style, l), cfg.imageSize));
    }
    return { id: l.id, name: l.name, prompt: `${l.name}, ${l.description}`, reference: rel };
  });
  return { locations };
}
