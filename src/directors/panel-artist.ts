import { promises as fs } from "node:fs";
import { StoppedError, type DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { panelPrompt, type PanelMode } from "../prompts.js";
import { composeReferenceSheet } from "../engine/ffmpeg.js";
import type { Cast, CharacterAsset, LocationAsset, Shot, Style, World } from "../types.js";

export interface PanelContext {
  di: DeepInfra;
  project: Project;
  style: Style;
  cast: Cast;
  world: World;
  cfg: StorytellerConfig;
  log: (m: string) => void;
}

export interface DrawOptions {
  /** How to draw: model sheet of everyone in shot, primary character only, style reference only, or plain text. */
  mode?: PanelMode;
  /** Extra corrective instruction appended to the prompt. */
  fix?: string;
  /** Write to this project-relative path instead of shots/<id>.png. */
  out?: string;
  /** Explicitly use the configured cloud editing fallback after quality failures. */
  escalate?: boolean;
  /** The replacement scene description supplies the camera and composition. */
  reframe?: boolean;
}

export function shotCast(shot: Shot, cast: Cast, world: World) {
  const chars = shot.characters
    .map((id) => cast.characters.find((c) => c.id === id))
    .filter((c): c is CharacterAsset => Boolean(c));
  const loc = world.locations.find((l) => l.id === shot.location);
  return { chars, loc };
}

/** Your own RunPod / local Klein server reads several reference images; DeepInfra gets one glued sheet. */
export function separateReferences(cfg: StorytellerConfig) {
  return cfg.imageProvider === "local";
}

/** Klein reads at most 4 references: up to 3 characters plus the location (4 characters if there is none). */
export const MAX_REFERENCES = 4;
export function separateRefs(chars: CharacterAsset[], loc: LocationAsset | undefined) {
  const keep = chars.slice(0, loc ? MAX_REFERENCES - 1 : MAX_REFERENCES);
  return { chars: keep, withLocation: Boolean(loc), files: [...keep.map((c) => c.master), ...(loc ? [loc.reference] : [])] };
}

/** An approved image that defines the film's look: a character master, else a location. */
export function styleAnchor(cast: Cast, world: World, prefer?: CharacterAsset): string | null {
  return prefer?.master ?? cast.characters[0]?.master ?? world.locations[0]?.reference ?? null;
}

/**
 * Draws one story panel and returns the mode actually used. Character shots are drawn from a reference
 * sheet so faces stay consistent; any reference failure falls back to plain text-to-image.
 */
export async function drawPanelWith(ctx: PanelContext, shot: Shot, opts: DrawOptions = {}): Promise<{ rel: string; mode: PanelMode }> {
  const { di, project, style, cast, world, cfg, log } = ctx;
  const rel = opts.out ?? `shots/${shot.id}.png`;
  const { chars, loc } = shotCast(shot, cast, world);
  let mode: PanelMode = opts.mode ?? (cfg.editModel && chars.length ? "sheet" : "text");
  if (!cfg.editModel) mode = "text";
  if ((mode === "sheet" || mode === "single-ref") && !chars.length) mode = "text";

  if (opts.escalate && cfg.editFallbackModel) {
    const anchor = styleAnchor(cast, world, chars[0]) ?? loc?.reference;
    if (anchor) {
      const escalatedMode: PanelMode = chars.length ? "single-ref" : "style-ref";
      const img = await di.editImageOnFallback(await fs.readFile(project.p(anchor)), panelPrompt(style, shot, chars, loc, escalatedMode, opts.fix, { reframe: opts.reframe }), cfg.imageSize, `${shot.id} quality escalation`);
      await project.write(rel, img);
      return { rel, mode: escalatedMode };
    }
  }

  if (mode !== "text") {
    const refs =
      mode === "sheet"
        ? [...chars.map((c) => c.master), ...(loc ? [loc.reference] : [])]
        : mode === "single-ref"
          ? [chars[0]!.master]
          : [styleAnchor(cast, world, chars[0])].filter((x): x is string => Boolean(x));
    if (refs.length) {
      try {
        const who = chars.length ? ` (${chars.map((c) => c.name).join(", ")})` : "";
        let img: Buffer;
        if (mode === "sheet" && separateReferences(cfg)) {
          // Klein takes up to 4 references natively. Glued into one sheet, the side-by-side layout got copied
          // into the panel (comic pages); sent apart, each is just "image N" in the prompt.
          const sep = separateRefs(chars, loc);
          img = await di.editImage(
            await Promise.all(sep.files.map((r) => fs.readFile(project.p(r)))),
            panelPrompt(style, shot, sep.chars, loc, mode, opts.fix, { separate: true, withLocation: sep.withLocation, reframe: opts.reframe }),
            cfg.imageSize,
            undefined,
            `${shot.id} refs×${sep.files.length}${who}`,
          );
        } else {
          const sheetRel = `shots/.refs/${shot.id}-${mode}.png`;
          await fs.mkdir(project.p("shots/.refs"), { recursive: true });
          await composeReferenceSheet(refs.map((r) => project.p(r)), project.p(sheetRel));
          img = await di.editImage(await fs.readFile(project.p(sheetRel)), panelPrompt(style, shot, chars, loc, mode, opts.fix, { reframe: opts.reframe }), cfg.imageSize, undefined, `${shot.id} ${mode}${who}`);
        }
        await project.write(rel, img);
        return { rel, mode };
      } catch (e) {
        if (e instanceof StoppedError) throw e;
        log(`  ⚠ ${shot.id}: reference edit failed (${(e as Error).message.slice(0, 120)}), using text-to-image`);
      }
    }
  }
  await project.write(rel, await di.generateImage(panelPrompt(style, shot, chars, loc, "text", opts.fix, { reframe: opts.reframe }), cfg.imageSize, undefined, `${shot.id} text`));
  return { rel, mode: "text" };
}

/** Edit the actual candidate, preserving the approved parts of the scene. */
export async function repairPanel(ctx: PanelContext, shot: Shot, source: string, opts: { out: string; fix: string; escalate?: boolean }): Promise<{ rel: string; mode: PanelMode }> {
  const { di, project, cfg, style, cast, world } = ctx;
  const { chars, loc } = shotCast(shot, cast, world);
  const reference = await fs.readFile(project.p(source));
  const prompt = "Edit this existing panel, not a new composition. Preserve its correct characters, framing, setting and rendering technique where consistent with the film style below. Correct only the specified defects. " +
    opts.fix + " Target scene and style: " + panelPrompt(style, shot, chars, loc, "text");
  const img = opts.escalate && cfg.editFallbackModel
    ? await di.editImageOnFallback(reference, prompt, cfg.imageSize, `${shot.id} repair escalation`)
    : await di.editImage(reference, prompt, cfg.imageSize, undefined, `${shot.id} candidate repair`);
  await project.write(opts.out, img);
  return { rel: opts.out, mode: chars.length ? "single-ref" : "style-ref" };
}

/** Back-compat wrapper. */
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
  return (await drawPanelWith({ di, project, style, cast, world, cfg, log }, shot)).rel;
}

export type { LocationAsset };
