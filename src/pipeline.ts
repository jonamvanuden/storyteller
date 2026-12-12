import { promises as fs, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type StorytellerConfig } from "./config.js";
import { DeepInfra, type FetchLike } from "./providers/deepinfra.js";
import { Project } from "./project.js";
import { analyzeStory } from "./directors/story-analyst.js";
import { directArt } from "./directors/art-director.js";
import { buildWorld, castCharacters } from "./directors/casting-director.js";
import { storyboard } from "./directors/storyboard-director.js";
import { drawPanel } from "./directors/panel-artist.js";
import { editTimeline } from "./directors/film-editor.js";
import { renderTimeline } from "./engine/render.js";
import { mediaDuration } from "./engine/ffmpeg.js";
import { pool } from "./util.js";
import type { Cast, NarrationClip, Shot, StoryBible, Storyboard, Style, Timeline, World } from "./types.js";

export const STAGES = ["analyze", "style", "cast", "world", "storyboard", "panels", "narrate", "timeline", "render"] as const;
export type Stage = (typeof STAGES)[number];

/** What each stage writes. A stage is skipped when its output exists (resumable). */
const OUTPUT: Record<Stage, string> = {
  analyze: "story-bible.json",
  style: "style.json",
  cast: "cast.json",
  world: "world.json",
  storyboard: "storyboard.json",
  panels: "shots/.done",
  narrate: "narration.json",
  timeline: "timeline.json",
  render: "renders/film.mp4",
};

const KOKORO_VOICES = { male: "am_michael", female: "af_heart", neutral: "am_michael" } as const;

export interface RunOptions {
  /** Re-run from this stage onward (discarding its and later outputs). */
  from?: Stage;
  /** Stop after this stage. */
  to?: Stage;
  log?: (m: string) => void;
}

export class Production {
  readonly cfg: StorytellerConfig;
  readonly project: Project;
  private _di?: DeepInfra;
  private log: (m: string) => void;

  constructor(
    dir: string,
    cfg: Partial<StorytellerConfig> = {},
    private fetchImpl?: FetchLike,
    log: (m: string) => void = (m) => console.log(m),
  ) {
    this.cfg = loadConfig({ ...readSettings(dir), ...stripUndef(cfg) });
    this.project = new Project(dir);
    this.log = log;
  }

  /** Lazily created so `render` works without an API key. */
  get di() {
    return (this._di ??= new DeepInfra(this.cfg, this.fetchImpl));
  }

  static async create(dir: string, script: string, cfg: Partial<StorytellerConfig> = {}, fetchImpl?: FetchLike) {
    await Project.create(dir, script);
    return new Production(dir, cfg, fetchImpl);
  }

  async run(opts: RunOptions = {}): Promise<string | null> {
    if (opts.log) this.log = opts.log;
    const fromIdx = opts.from ? STAGES.indexOf(opts.from) : 0;
    const toIdx = opts.to ? STAGES.indexOf(opts.to) : STAGES.length - 1;
    if (opts.from) await this.invalidate(opts.from);
    for (let i = fromIdx; i <= toIdx; i++) {
      const stage = STAGES[i]!;
      if (this.project.has(OUTPUT[stage])) {
        this.log(`✓ ${stage} (cached)`);
        continue;
      }
      this.log(`▶ ${stage}`);
      await this.stage(stage);
    }
    return this.project.has(OUTPUT.render) ? this.project.p(OUTPUT.render) : null;
  }

  /** Delete a stage's output and everything downstream of it. */
  async invalidate(stage: Stage) {
    for (const s of STAGES.slice(STAGES.indexOf(stage))) {
      await this.project.remove(OUTPUT[s]);
      if (s === "cast") await this.project.remove("characters");
      if (s === "world") await this.project.remove("locations");
      if (s === "panels") await this.project.remove("shots");
      if (s === "narrate") await this.project.remove("audio");
      if (s === "render") await this.project.remove("renders");
    }
  }

  /** Regenerate a single shot's panel (and optionally its narration), then re-edit and re-render. */
  async regenerateShot(shotId: string, opts: { narration?: boolean; render?: boolean } = {}) {
    const id = /^\d+$/.test(shotId) ? `shot_${shotId.padStart(3, "0")}` : shotId;
    const board = await this.project.readJson<Storyboard>("storyboard.json");
    const shot = board.shots.find((s) => s.id === id);
    if (!shot) throw new Error(`no shot ${id} (have ${board.shots[0]?.id}..${board.shots.at(-1)?.id})`);
    this.log(`▶ redrawing ${id}`);
    await drawPanel(this.di, this.project, shot, await this.style(), await this.cast(), await this.world(), this.cfg, this.log);
    if (opts.narration && this.project.has("narration.json")) {
      const clips = await this.project.readJson<NarrationClip[]>("narration.json");
      const idx = clips.findIndex((c) => c.shotId === id);
      await this.project.remove(`audio/${id}.wav`);
      const clip = await this.narrateShot(shot, await this.bible());
      if (idx >= 0) clips[idx] = clip;
      await this.project.writeJson("narration.json", clips);
    }
    await this.project.remove(OUTPUT.timeline);
    await this.project.remove(OUTPUT.render);
    if (opts.render !== false) return this.run({ from: "timeline" });
    return null;
  }

  private async stage(stage: Stage) {
    const p = this.project;
    switch (stage) {
      case "analyze": {
        const bible = await analyzeStory(this.di, await p.readText("script.txt"));
        await p.writeJson("story-bible.json", bible);
        this.log(`  "${bible.title}" — ${bible.characters.length} characters, ${bible.locations.length} locations`);
        break;
      }
      case "style": {
        const style = await directArt(this.di, await this.bible(), this.cfg.styleHint);
        await p.writeJson("style.json", style);
        this.log(`  style: ${style.name} (${style.colorMode})`);
        break;
      }
      case "cast":
        await p.writeJson("cast.json", await castCharacters(this.di, p, await this.bible(), await this.style(), this.cfg, this.log));
        break;
      case "world":
        await p.writeJson("world.json", await buildWorld(this.di, p, await this.bible(), await this.style(), this.cfg, this.log));
        break;
      case "storyboard": {
        const board = await storyboard(this.di, await p.readText("script.txt"), await this.bible(), await this.style(), this.cfg.targetSeconds, this.log);
        await p.writeJson("storyboard.json", board);
        this.log(`  ${board.shots.length} shots`);
        break;
      }
      case "panels": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const [style, cast, world] = [await this.style(), await this.cast(), await this.world()];
        await pool(board.shots, this.cfg.concurrency, async (shot) => {
          if (p.has(`shots/${shot.id}.png`)) return;
          this.log(`  drawing ${shot.id}: ${shot.visual.slice(0, 70)}`);
          await drawPanel(this.di, p, shot, style, cast, world, this.cfg, this.log);
        });
        await p.write("shots/.done", new Date().toISOString());
        break;
      }
      case "narrate": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const bible = await this.bible();
        const clips = await pool(board.shots, this.cfg.concurrency, (shot) => this.narrateShot(shot, bible));
        await p.writeJson("narration.json", clips);
        break;
      }
      case "timeline": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const clips = await p.readJson<NarrationClip[]>("narration.json");
        const tl = editTimeline(p.id, board, clips, this.cfg);
        await p.writeJson("timeline.json", tl);
        this.log(`  ${tl.shots.length} shots, ${tl.duration.toFixed(1)}s`);
        break;
      }
      case "render": {
        const tl = await p.readJson<Timeline>("timeline.json");
        if (this.cfg.music) tl.music = this.cfg.music;
        const out = await renderTimeline(p, tl, {
          motion: this.cfg.motion,
          captions: this.cfg.captions,
          musicVolume: this.cfg.musicVolume,
          concurrency: this.cfg.concurrency,
          supersample: 2,
          log: this.log,
        });
        this.log(`  🎬 ${p.p(out)}`);
        break;
      }
    }
  }

  private async narrateShot(shot: Shot, bible: StoryBible): Promise<NarrationClip> {
    if (!shot.narration.trim()) return { shotId: shot.id, file: null, duration: 0 };
    const rel = `audio/${shot.id}.wav`;
    if (!this.project.has(rel)) {
      if (this.cfg.voice === "auto") this.cfg.voice = KOKORO_VOICES[bible.narrator.gender] ?? "am_michael";
      this.log(`  narrating ${shot.id}`);
      await this.project.write(rel, await this.di.speak(shot.narration));
    }
    return { shotId: shot.id, file: rel, duration: await mediaDuration(this.project.p(rel)) };
  }

  bible = () => this.project.readJson<StoryBible>("story-bible.json");
  style = () => this.project.readJson<Style>("style.json");
  cast = () => this.project.readJson<Cast>("cast.json");
  world = () => this.project.readJson<World>("world.json");

  async status() {
    return Promise.all(
      STAGES.map(async (s) => ({ stage: s, done: this.project.has(OUTPUT[s]) })),
    );
  }
}

/** Per-project settings (written by the web studio), e.g. style, voice, aspect. */
export function readSettings(dir: string): Partial<StorytellerConfig> {
  const f = path.join(dir, "settings.json");
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Partial<StorytellerConfig>;
  } catch {
    return {};
  }
}

const stripUndef = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

export async function readScript(file: string) {
  return fs.readFile(file, "utf8");
}
