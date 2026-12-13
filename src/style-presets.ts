import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { styleClause, withoutPanelWords } from "./prompts.js";
import { StyleSchema, type Style } from "./types.js";

/**
 * Style presets (storyteller-short): a fixed look for every film made in it.
 *
 * A preset is a folder `<library>/<id>/` with `preset.json`, the drawn `samples/sample-N.png`, and once you have
 * approved three of them `ref-1.png`, `ref-2.png`, `ref-3.png`. From then on the preset is frozen: every portrait,
 * background and panel of a film in this style is drawn FROM those three images (Klein 4B takes up to 4 references,
 * the 4th slot holds the shot's character or location), and the style text never changes.
 */
export interface StylePreset {
  id: string;
  name: string;
  /** What you asked for ("gritty black and white manga, red only on screens"). */
  description: string;
  /** The art family it builds on (manga, noir, anime, ...). */
  artStyle: string;
  /** The frozen style text every prompt starts with. */
  style: Style;
  /** Drawn candidates, relative to the preset folder. */
  samples: string[];
  /** The three approved style references, relative to the preset folder; empty until approved. */
  refs: string[];
  /** Set once three samples are approved; a frozen preset never changes its look. */
  approvedAt: string | null;
  createdAt: string;
}

export const STYLE_REF_COUNT = 3;
/** Samples drawn per round, to pick three from. */
export const SAMPLE_COUNT = 6;

/** What the samples show: varied subjects, so the three you keep teach the style, not one scene. */
export const SAMPLE_SUBJECTS = [
  "a tired man in his thirties, upper body, looking at the viewer",
  "a young woman in close-up, startled, glancing over her shoulder",
  "an empty bedroom at night, a phone glowing on the bed",
  "a rain-soaked street with one flickering streetlight",
  "an extreme close-up of a hand holding an old key",
  "a figure running down a long hallway, motion and tension",
];

export class StylePresets {
  constructor(public readonly dir: string) {}

  folder(id: string) {
    return path.join(this.dir, id);
  }
  file(id: string, rel: string) {
    const f = path.resolve(this.folder(id), rel);
    if (!f.startsWith(path.resolve(this.folder(id)) + path.sep)) throw new Error("bad path");
    return f;
  }

  async list(): Promise<StylePreset[]> {
    if (!existsSync(this.dir)) return [];
    const out: StylePreset[] = [];
    for (const e of await fs.readdir(this.dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = await this.get(e.name).catch(() => null);
      if (p) out.push(p);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(id: string): Promise<StylePreset> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`no such style preset: ${id}`);
    const f = path.join(this.folder(id), "preset.json");
    if (!existsSync(f)) throw new Error(`no such style preset: ${id}`);
    const raw = JSON.parse(await fs.readFile(f, "utf8")) as StylePreset;
    return { ...raw, style: StyleSchema.parse(raw.style) };
  }

  async save(p: StylePreset) {
    await fs.mkdir(this.folder(p.id), { recursive: true });
    await fs.writeFile(path.join(this.folder(p.id), "preset.json"), JSON.stringify(p, null, 2));
  }

  /** A new preset id from its name. */
  newId(name: string) {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "style";
    let id = base;
    for (let i = 2; existsSync(this.folder(id)); i++) id = `${base}-${i}`;
    return id;
  }

  async create(name: string, description: string, artStyle: string, style: Style): Promise<StylePreset> {
    const p: StylePreset = { id: this.newId(name), name: name.trim() || "Style", description, artStyle, style, samples: [], refs: [], approvedAt: null, createdAt: new Date().toISOString() };
    await this.save(p);
    return p;
  }

  async addSample(id: string, png: Buffer): Promise<string> {
    const p = await this.get(id);
    if (p.approvedAt) throw new Error("this style is frozen: its three references are approved");
    await fs.mkdir(path.join(this.folder(id), "samples"), { recursive: true });
    const rel = `samples/sample-${p.samples.length + 1}.png`;
    await fs.writeFile(this.file(id, rel), png);
    p.samples.push(rel);
    await this.save(p);
    return rel;
  }

  /** Keep exactly three samples as the style references and freeze the preset. */
  async approve(id: string, pick: string[]): Promise<StylePreset> {
    const p = await this.get(id);
    if (p.approvedAt) throw new Error("this style is already frozen");
    const chosen = [...new Set(pick)];
    if (chosen.length !== STYLE_REF_COUNT) throw new Error(`pick exactly ${STYLE_REF_COUNT} samples`);
    for (const s of chosen) if (!p.samples.includes(s)) throw new Error(`not a sample of this style: ${s}`);
    p.refs = [];
    for (let i = 0; i < chosen.length; i++) {
      const rel = `ref-${i + 1}.png`;
      await fs.copyFile(this.file(id, chosen[i]!), this.file(id, rel));
      p.refs.push(rel);
    }
    p.approvedAt = new Date().toISOString();
    await this.save(p);
    return p;
  }

  async remove(id: string) {
    await this.get(id);
    await fs.rm(this.folder(id), { recursive: true, force: true });
  }
}

/** The prompt for one style sample: the frozen style text + a varied subject, as one clean full-frame image. */
export function samplePrompt(style: Style, subject: string) {
  const avoid = withoutPanelWords(style.avoid ?? "");
  return `${styleClause(style)}. One single full-frame illustration: ${subject}. A clear example of this art style.${avoid ? ` Avoid: ${avoid}.` : ""}`;
}
