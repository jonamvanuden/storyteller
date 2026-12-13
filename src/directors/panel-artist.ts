import { promises as fs } from "node:fs";
import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import type { StorytellerConfig } from "../config.js";
import { panelPrompt, presetPanelPrompt, type PanelMode } from "../prompts.js";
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
  /** A style preset's 3 frozen reference images (project-relative); every image is drawn from them. */
  styleRefs?: string[];
}

/** Where a film keeps its copy of the style preset's references. */
export const STYLE_REFS_DIR = "style-refs";

/** The film's style references (style preset), in order; empty without a preset. */
export function styleRefs(project: Project): string[] {
  const out: string[] = [];
  for (let i = 1; i <= 3; i++) if (project.has(`${STYLE_REFS_DIR}/ref-${i}.png`)) out.push(`${STYLE_REFS_DIR}/ref-${i}.png`);
  return out;
}

/**
 * The 4th reference next to the 3 style images: the character or the location, whichever matters more in the shot.
 * Wide and establishing shots are about the place; anything closer is about the main character.
 */
export function presetSlot(shot: Shot, chars: CharacterAsset[], loc: LocationAsset | undefined): { kind: "character"; char: CharacterAsset } | { kind: "location"; loc: LocationAsset } | null {
  const placeShot = shot.shotType === "establishing" || shot.shotType === "wide";
  if (chars.length && !(placeShot && loc)) return { kind: "character", char: chars[0]! };
  if (loc) return { kind: "location", loc };
  if (chars.length) return { kind: "character", char: chars[0]! };
  return null;
}

export interface DrawOptions {
  /** How to draw: model sheet of everyone in shot, primary character only, style reference only, or plain text. */
  mode?: PanelMode;
  /** Extra corrective instruction appended to the prompt. */
  fix?: string;
  /** Write to this project-relative path instead of shots/<id>.png. */
  out?: string;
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
  // a style preset: always draw from its 3 style images (+ the character or location), whatever the mode
  if (ctx.styleRefs?.length && cfg.editModel) return drawWithPreset(ctx, shot, chars, loc, rel, opts);
  let mode: PanelMode = opts.mode ?? (cfg.editModel && chars.length ? "sheet" : "text");
  if (!cfg.editModel) mode = "text";
  if ((mode === "sheet" || mode === "single-ref") && !chars.length) mode = "text";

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
            panelPrompt(style, shot, sep.chars, loc, mode, opts.fix, { separate: true, withLocation: sep.withLocation }),
            cfg.imageSize,
            undefined,
            `${shot.id} refs×${sep.files.length}${who}`,
          );
        } else {
          const sheetRel = `shots/.refs/${shot.id}-${mode}.png`;
          await fs.mkdir(project.p("shots/.refs"), { recursive: true });
          await composeReferenceSheet(refs.map((r) => project.p(r)), project.p(sheetRel));
          img = await di.editImage(await fs.readFile(project.p(sheetRel)), panelPrompt(style, shot, chars, loc, mode, opts.fix), cfg.imageSize, undefined, `${shot.id} ${mode}${who}`);
        }
        await project.write(rel, img);
        return { rel, mode };
      } catch (e) {
        log(`  ⚠ ${shot.id}: reference edit failed (${(e as Error).message.slice(0, 120)}), using text-to-image`);
      }
    }
  }
  await project.write(rel, await di.generateImage(panelPrompt(style, shot, chars, loc, "text", opts.fix), cfg.imageSize, undefined, `${shot.id} text`));
  return { rel, mode: "text" };
}

async function drawWithPreset(ctx: PanelContext, shot: Shot, chars: CharacterAsset[], loc: LocationAsset | undefined, rel: string, opts: DrawOptions): Promise<{ rel: string; mode: PanelMode }> {
  const { di, project, style, cfg } = ctx;
  // "style-ref" / "text" redraws (after a style problem or a wrong reference) use the style images alone
  const styleOnly = opts.mode === "style-ref" || opts.mode === "text";
  const slot = styleOnly ? null : presetSlot(shot, chars, loc);
  const files = [...ctx.styleRefs!, ...(slot ? [slot.kind === "character" ? slot.char.master : slot.loc.reference] : [])];
  const img = await di.editImage(
    await Promise.all(files.map((f) => fs.readFile(project.p(f)))),
    presetPanelPrompt(style, shot, chars, loc, ctx.styleRefs!.length, slot, opts.fix),
    cfg.imageSize,
    undefined,
    `${shot.id} style×${ctx.styleRefs!.length}${slot ? ` + ${slot.kind === "character" ? slot.char.name : slot.loc.name}` : ""}`,
  );
  await project.write(rel, img);
  return { rel, mode: styleOnly ? "style-ref" : "sheet" };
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
