import { promises as fs, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type StorytellerConfig } from "./config.js";
import { DeepInfra, type FetchLike } from "./providers/deepinfra.js";
import { Project } from "./project.js";
import { analyzeStory } from "./directors/story-analyst.js";
import { directArt } from "./directors/art-director.js";
import { buildWorld, castCharacters } from "./directors/casting-director.js";
import { storyboard } from "./directors/storyboard-director.js";
import { drawPanelWith, type PanelContext } from "./directors/panel-artist.js";
import { drawSupervisedPanel } from "./directors/continuity-supervisor.js";
import { editTimeline } from "./directors/film-editor.js";
import { renderTimeline } from "./engine/render.js";
import { renderWithRemotion } from "./engine/remotion.js";
import { scoreFilm } from "./directors/music-director.js";
import { rewriteForRetention } from "./directors/script-doctor.js";
import { mediaDuration } from "./engine/ffmpeg.js";
import { pool } from "./util.js";
import type { Cast, NarrationClip, Shot, StoryBible, Storyboard, Style, Timeline, World } from "./types.js";

export const STAGES = ["analyze", "style", "cast", "world", "storyboard", "panels", "narrate", "timeline", "music", "render"] as const;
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
  music: "music.json",
  render: "renders/film.mp4",
};

const KOKORO_VOICES = { male: "am_michael", female: "af_heart", neutral: "am_michael" } as const;

/** Music only depends on the story and storyboard, not on panels, voice or timing tweaks. */
const MUSIC_INVALIDATED_BY: Stage[] = ["analyze", "style", "storyboard", "music"];

export interface MusicInfo {
  mode: "ai" | "file" | "none";
  file: string | null;
  prompt?: string;
  mood?: string;
}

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
      if (s === "music" && !MUSIC_INVALIDATED_BY.includes(stage)) continue;
      await this.project.remove(OUTPUT[s]);
      if (s === "music") {
        await this.project.remove("audio/music.mp3");
        await this.project.remove("audio/music.wav");
      }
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
    await this.drawShot(shot, await this.panelContext());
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
        if (this.cfg.retentionRewrite && !p.has("script.original.txt")) {
          const original = await p.readText("script.txt");
          await p.write("script.original.txt", original);
          const rewritten = await rewriteForRetention(this.di, original);
          await p.write("script.txt", rewritten + "\n");
          this.log(`  script rewritten for retention (original kept in script.original.txt)`);
        } else if (!this.cfg.retentionRewrite && p.has("script.original.txt")) {
          await p.write("script.txt", await p.readText("script.original.txt"));
          await p.remove("script.original.txt");
          this.log("  restored the original script");
        }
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
        const board = await storyboard(this.di, await p.readText("script.txt"), await this.bible(), await this.style(), {
          targetSeconds: this.cfg.targetSeconds,
          pacing: this.cfg.pacing,
          maxShots: this.cfg.maxShots,
          speechSpeed: this.cfg.speechSpeed,
        }, this.log);
        await p.writeJson("storyboard.json", board);
        const roles = board.shots.reduce<Record<string, number>>((m, s) => ((m[s.loop] = (m[s.loop] ?? 0) + 1), m), {});
        this.log(`  ${board.shots.length} shots (${this.cfg.pacing} pacing) · loops: ${Object.entries(roles).map(([k, v]) => `${k} ${v}`).join(", ")}`);
        break;
      }
      case "panels": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const ctx = await this.panelContext();
        if (this.cfg.qa) this.log(`  continuity supervisor on (${this.cfg.qaModel}, up to ${this.cfg.qaRetries} redraws)`);
        await pool(board.shots, this.cfg.concurrency, async (shot) => {
          if (p.has(`shots/${shot.id}.png`)) return;
          this.log(`  drawing ${shot.id}: ${shot.visual.slice(0, 70)}`);
          await this.drawShot(shot, ctx);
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
        const tl = editTimeline(p.id, board, clips, this.cfg, {
          bible: await this.bible().catch(() => null),
          style: await this.style().catch(() => null),
          script: await p.readText("script.txt"),
        });
        await p.writeJson("timeline.json", tl);
        this.log(`  ${tl.shots.length} shots, ${tl.duration.toFixed(1)}s`);
        break;
      }
      case "music": {
        await p.writeJson("music.json", await this.makeMusic());
        break;
      }
      case "render": {
        const tl = await p.readJson<Timeline>("timeline.json");
        tl.music = await this.musicTrack();
        if (this.cfg.engine === "remotion") {
          try {
            const out = await renderWithRemotion(p, tl, {
              captions: this.cfg.captions,
              musicVolume: this.cfg.musicVolume,
              music: tl.music,
              titleCard: this.cfg.titleCard,
              browserExecutable: this.cfg.browser,
              log: this.log,
            });
            this.log(`  🎬 ${p.p(out)}`);
            break;
          } catch (e) {
            this.log(`  ⚠ Remotion render failed, falling back to ffmpeg: ${(e as Error).message.split("\n")[0]}`);
          }
        }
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

  private async panelContext(): Promise<PanelContext> {
    return { di: this.di, project: this.project, style: await this.style(), cast: await this.cast(), world: await this.world(), cfg: this.cfg, log: this.log };
  }

  /** Draw one panel, through the continuity supervisor when QA is on. */
  private async drawShot(shot: Shot, ctx: PanelContext) {
    if (this.cfg.qa) await drawSupervisedPanel(ctx, shot);
    else await drawPanelWith(ctx, shot);
  }

  private async makeMusic(): Promise<MusicInfo> {
    const p = this.project;
    if (this.cfg.musicMode === "none") {
      this.log("  no music");
      return { mode: "none", file: null };
    }
    if (this.cfg.music) {
      this.log(`  using your track: ${this.cfg.music}`);
      return { mode: "file", file: this.cfg.music };
    }
    if (this.cfg.musicMode === "file") {
      this.log("  ⚠ music set to your own track but none uploaded — no music");
      return { mode: "none", file: null };
    }
    const tl = await p.readJson<Timeline>("timeline.json");
    const brief = await scoreFilm(this.di, await this.bible(), await this.style(), await p.readJson<Storyboard>("storyboard.json"), tl.duration, this.cfg.musicHint);
    this.log(`  score: ${brief.prompt}`);
    // a few seconds longer than the film so the end fade never hits the loop point
    const audio = await this.di.generateMusic(brief.prompt, Math.min(240, Math.ceil(tl.duration) + 6));
    const rel = `audio/music.${audio.subarray(0, 4).toString("ascii") === "RIFF" ? "wav" : "mp3"}`;
    await p.write(rel, audio);
    return { mode: "ai", file: rel, prompt: brief.prompt, mood: brief.mood };
  }

  /** Track for the render: settings/CLI file wins, else the music stage's output. */
  private async musicTrack(): Promise<string | null> {
    if (this.cfg.musicMode === "none") return null;
    if (this.cfg.music) return this.cfg.music;
    if (!this.project.has("music.json")) return null;
    const m = await this.project.readJson<MusicInfo>("music.json");
    return m.mode === "none" ? null : m.file;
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
