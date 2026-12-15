import { promises as fs, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type StorytellerConfig } from "./config.js";
import { DeepInfra, StoppedError, type CallEvent, type FetchLike, type ImageWait } from "./providers/deepinfra.js";
import { Project } from "./project.js";
import { analyzeStory } from "./directors/story-analyst.js";
import { directArt } from "./directors/art-director.js";
import { buildWorld, castCharacters } from "./directors/casting-director.js";
import { storyboard } from "./directors/storyboard-director.js";
import { drawPanelWith, type PanelContext } from "./directors/panel-artist.js";
import { drawPanelUntilAccepted, requiredPanelVersion, type QAReport } from "./directors/continuity-supervisor.js";
import { editTimeline, hookLine } from "./directors/film-editor.js";
import { ANIM_DIR, ANIM_MANIFEST, animateShots, type Animations } from "./directors/animator.js";
import { renderTimeline } from "./engine/render.js";
import { renderWithRemotion } from "./engine/remotion.js";
import { MusicLibrary, pickTrack } from "./music-library.js";
import { actRequestSeconds, joinActs, planActs, scoreActs, scoreFilm } from "./directors/music-director.js";
import { rewriteForRetention, sharpenHook } from "./directors/script-doctor.js";
import { getArtStyle } from "./styles.js";
import { mediaDuration } from "./engine/ffmpeg.js";
import { pool } from "./util.js";
import type { Cast, NarrationClip, Shot, StoryBible, Storyboard, Style, Timeline, World } from "./types.js";

// The storyboard comes before cast and world: it only needs the story bible and the style, never the
// images. That way every image step (cast, world, panels) runs back to back, which keeps a serverless
// GPU (RunPod) warm instead of idling while the LLM writes the storyboard.
export const STAGES = ["analyze", "style", "storyboard", "cast", "world", "panels", "narrate", "timeline", "music", "render"] as const;
export type Stage = (typeof STAGES)[number];

/** Stages that draw on the image server. */
const IMAGE_STAGES: Stage[] = ["cast", "world", "panels"];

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

/**
 * What each stage is built from. Re-running a stage removes only the stages that depend on it, so
 * re-running the storyboard keeps the character portraits and backgrounds, and redrawing the cast
 * keeps the storyboard and the narration.
 */
export const DEPENDS_ON: Record<Stage, Stage[]> = {
  analyze: [],
  style: ["analyze"],
  storyboard: ["analyze", "style"],
  cast: ["analyze", "style"],
  world: ["analyze", "style"],
  panels: ["storyboard", "cast", "world"],
  narrate: ["storyboard"],
  timeline: ["storyboard", "panels", "narrate"],
  // music only follows the story and storyboard, not panels, voice or timing tweaks
  music: ["analyze", "style", "storyboard"],
  render: ["timeline", "music"],
};

/** The stage plus everything that (transitively) depends on it, in pipeline order. */
export function downstreamOf(stage: Stage): Stage[] {
  const hit = new Set<Stage>([stage]);
  for (const s of STAGES) if (DEPENDS_ON[s].some((d) => hit.has(d))) hit.add(s);
  return STAGES.filter((s) => hit.has(s));
}

export interface MusicInfo {
  mode: "ai" | "file" | "none" | "library";
  /** Library mode: the chosen track and why. */
  track?: { id: string; title: string; reason: string };
  file: string | null;
  prompt?: string;
  mood?: string;
  /** Long films: the score in acts, crossfaded into `file`. */
  acts?: { start: number; end: number; prompt: string; mood: string; file: string }[];
}

/** What each step does, printed when it starts. */
const STAGE_INFO: Record<Stage, string> = {
  analyze: "reading the script: characters, locations, tone, emotional arc",
  style: "art director picks the visual style for every image",
  cast: "drawing one reference portrait per character",
  world: "drawing one background reference per location",
  storyboard: "director plans every shot: framing, camera, effects, loops",
  panels: "drawing every shot",
  narrate: "recording the narrator, one clip per shot",
  timeline: "editing: timing from real audio, camera moves, transitions, effects",
  music: "scoring the film",
  render: "rendering the final video",
};

const KIND_ICON: Record<CallEvent["kind"], string> = { llm: "🧠", vision: "👁", image: "🖼", edit: "🎨", voice: "🎙", music: "🎵", video: "🎬" };

const fmtTime = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`);
const shortModel = (m: string) => m.split("/").pop() ?? m;
const clip = (s: string, n = 60) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export interface QAStats {
  /** Panels that went through the art check. */
  panels: number;
  passedFirst: number;
  /** Images the art check rejected (every failed attempt counts). */
  rejected: number;
  redraws: number;
  /** Panels that failed at first but passed after a redraw. */
  fixed: number;
  /** Panels still off after all redraws (best attempt kept). */
  belowStandard: string[];
  /** Panels where the check itself was unavailable. */
  unchecked: number;
  reasons: Record<string, number>;
}

export interface RunStats {
  calls: Record<CallEvent["kind"], number>;
  failed: number;
  cost: number;
  apiMs: number;
  qa: QAStats;
}

const emptyQA = (): QAStats => ({ panels: 0, passedFirst: 0, rejected: 0, redraws: 0, fixed: 0, belowStandard: [], unchecked: 0, reasons: {} });

export function qaLine(q: QAStats): string {
  if (!q.panels) return "";
  const reasons = Object.entries(q.reasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
  return [
    `${q.panels} panels checked`,
    `${q.passedFirst} passed first time`,
    `${q.rejected} image${q.rejected === 1 ? "" : "s"} rejected`,
    `${q.redraws} redraw${q.redraws === 1 ? "" : "s"}`,
    q.fixed ? `${q.fixed} fixed` : "",
    q.belowStandard.length ? `${q.belowStandard.length} blocked below standard (${q.belowStandard.join(", ")})` : "",
    q.unchecked ? `${q.unchecked} unchecked (art check unavailable)` : "",
    reasons ? `reasons: ${reasons}` : "",
  ].filter(Boolean).join(" · ");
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
  /** API usage of this Production instance. */
  readonly stats: RunStats = { calls: { llm: 0, vision: 0, image: 0, edit: 0, voice: 0, music: 0, video: 0 }, failed: 0, cost: 0, apiMs: 0, qa: emptyQA() };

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
    if (!this._di) {
      this._di = new DeepInfra(this.cfg, this.fetchImpl);
      this._di.onEvent = (e) => this.onCall(e);
      this._di.onWait = (w) => this.onImageWait(w);
      this._di.onNote = (line) => this.log(line);
      this._di.onImageRetry = ({ attempt, reason }) =>
        this.log(`  ↻ image server: request stalled (${reason}), checking the worker and retrying (${attempt + 1}/3)`);
      this._di.onFallback = (min) => {
        this.fellBack = true;
        this.log(`  ↪ no RunPod GPU after ${min} min: this run finishes its images on DeepInfra (${shortModel(this.cfg.imageModel)}); the film stays set to RunPod`);
        this.onStatus(null);
      };
    }
    return this._di;
  }

  /** The stage that is running now (studio status card); null when the run ends. */
  onStage: (s: Stage | null) => void = () => {};
  private stopRequested = false;
  /** This run switched its images to DeepInfra because no RunPod GPU came up. */
  fellBack = false;

  /** Stop cleanly: the call in flight finishes, nothing new starts, everything finished stays saved. */
  stop() {
    this.stopRequested = true;
    this._di?.stop();
  }

  /** Live "waiting for the image server" status (studio shows it with a timer). */
  onStatus: (w: ImageWait | null) => void = () => {};
  private waitLog: { state: string; at: number; since: number } | null = null;

  private onImageWait(w: ImageWait | null) {
    this.onStatus(w);
    if (!w) {
      if (this.waitLog) this.log(`  ✓ image server ready after ${fmtTime(Date.now() - this.waitLog.since)}`);
      this.waitLog = null;
      return;
    }
    const what = w.message ?? (w.state === "gpu" ? "waiting for a GPU worker (none free yet, or one is being assigned)" : w.state === "starting" ? "worker is starting" : w.state === "unhealthy" ? "the worker is unhealthy" : "worker is up, loading the models");
    // log on every change, and every 30 s while it stays the same
    if (!this.waitLog || this.waitLog.state !== w.state || Date.now() - this.waitLog.at > 30_000) {
      this.log(`  ⏳ image server: ${what} · ${fmtTime(Date.now() - w.since)}${w.detail ? ` (${w.detail})` : ""}`);
      this.waitLog = { state: w.state, at: Date.now(), since: w.since };
    }
  }

  /** One log line per API call: what, which model, how long, tokens, reported cost. */
  private onCall(e: CallEvent) {
    const s = this.stats;
    s.apiMs += e.ms;
    if (!e.ok) {
      s.failed++;
      this.log(`    ✗ ${KIND_ICON[e.kind]} ${e.label} · ${shortModel(e.model)} · failed after ${fmtTime(e.ms)}: ${e.error}`);
      return;
    }
    s.calls[e.kind]++;
    if (e.cost) s.cost += e.cost;
    const parts = [
      `${KIND_ICON[e.kind]} ${e.label}`,
      shortModel(e.model),
      e.note,
      e.tokensIn !== undefined ? `${e.tokensIn.toLocaleString("en")}→${(e.tokensOut ?? 0).toLocaleString("en")} tok` : undefined,
      fmtTime(e.ms),
      e.cost ? `$${e.cost.toFixed(4)}` : undefined,
    ].filter(Boolean);
    this.log(`    ${parts.join(" · ")}`);
  }

  private header() {
    const c = this.cfg;
    const art = getArtStyle(c.artStyle);
    this.log(`🎬 ${this.project.id} · art style ${art.label} · quality ${c.quality} · pacing ${c.pacing} · ${c.width}×${c.height} · renderer ${c.engine}`);
    this.log(`   🖼 image generation: ${imageGenLabel(c)}`);
    if (c.musicMode === "ai" || c.musicMode === "library") this.log(`   🎵 music generation: ${musicGenLabel(c)}`);
    if (c.animate) this.log(`   🎞 animations: ${c.animateCount} × ${c.animateSeconds}s (shot 1 + the most dynamic shots), Wan 2.2 14B on your PC (${c.animateBaseUrl})`);
    this.log(`   models: director ${shortModel(c.llmModel)} · images ${shortModel(c.imageModel)}${c.imageProvider === "local" ? ` (local @ ${c.imageBaseUrl})` : ""} · characters ${c.editModel ? shortModel(c.editModel) : "off"} · voice ${shortModel(c.ttsModel)} (${c.voice}) · music ${c.musicMode === "ai" ? shortModel(c.musicModel) : c.musicMode} · art check ${c.qa ? `${shortModel(c.qaModel)}, ${c.qaRetries} redraws per round, automatic repair until accepted` : "off"}`);
  }

  private summary(ms: number) {
    const s = this.stats;
    const calls = (Object.entries(s.calls) as [CallEvent["kind"], number][]).filter(([, n]) => n).map(([k, n]) => `${KIND_ICON[k]} ${n} ${k}`);
    if (!calls.length && !s.failed) return;
    if (s.qa.panels) this.log(`🔎 ${qaLine(s.qa)}`);
    const images = s.calls.image + s.calls.edit;
    const kept = images - s.qa.rejected;
    this.log(`📊 ${calls.join(" · ")}${s.failed ? ` · ✗ ${s.failed} failed` : ""} · API time ${fmtTime(s.apiMs)} · total ${fmtTime(ms)}${s.cost ? ` · reported cost $${s.cost.toFixed(3)} (images not itemised)` : ""}`);
    if (images) this.log(`🖼 images: ${images} generated · ${s.qa.rejected} rejected by the art check · ${kept} passed or unchecked${s.qa.panels ? ` · rejection rate ${Math.round((100 * s.qa.rejected) / Math.max(1, s.qa.panels + s.qa.redraws))}% of checked images` : ""}`);
  }

  static async create(dir: string, script: string, cfg: Partial<StorytellerConfig> = {}, fetchImpl?: FetchLike) {
    await Project.create(dir, script);
    return new Production(dir, cfg, fetchImpl);
  }

  async run(opts: RunOptions = {}): Promise<string | null> {
    if (opts.log) this.log = opts.log;
    // Stages before `from` are not re-run: done ones are skipped below, missing ones get made.
    // (With dependency-based invalidation an earlier stage in the list can be missing too.)
    const fromIdx = 0;
    const toIdx = opts.to ? STAGES.indexOf(opts.to) : STAGES.length - 1;
    if (this.cfg.imageProvider === "local" && this.cfg.imageServer === "runpod" && !this.cfg.imageBaseUrl)
      throw new Error("Image generation is set to RunPod, but no RunPod URL is set: put STORYTELLER_RUNPOD_URL (and STORYTELLER_RUNPOD_KEY) in .env and restart, or pick Local PC / DeepInfra");
    if (opts.from) await this.invalidate(opts.from);
    // Normal resume migrates existing films to strict QA without regenerating accepted artwork.
    // The explicit render-only command retains its no-AI contract for completed legacy films.
    if (!opts.from && this.cfg.qa && toIdx >= STAGES.indexOf("panels") && this.project.has(OUTPUT.panels) && this.project.has("storyboard.json")) {
      const board = await this.project.readJson<Storyboard>("storyboard.json");
      if ((await Promise.all(board.shots.map((shot) => this.panelAccepted(shot)))).some((ok) => !ok)) {
        await this.project.remove(OUTPUT.panels);
        await this.project.remove(OUTPUT.timeline);
        await this.project.remove(OUTPUT.render);
        this.log("  🔎 Rechecking existing panels against the strict QA gate");
      }
    }
    if (!opts.from) await this.syncAnimations(toIdx);
    const t0 = Date.now();
    this.header();
    for (let i = fromIdx; i <= toIdx; i++) {
      const stage = STAGES[i]!;
      const n = `[${i + 1}/${STAGES.length}]`;
      if (this.project.has(OUTPUT[stage])) {
        this.log(`✓ ${n} ${stage}: already done, reusing`);
        continue;
      }
      if (this.stopRequested) throw new StoppedError();
      this.log(`▶ ${n} ${stage}: ${STAGE_INFO[stage]}`);
      this.onStage(stage);
      const ts = Date.now();
      // tiny keep-warm images only while an image stage waits on its last reviews (see DeepInfra.keepWarm)
      const drawing = IMAGE_STAGES.includes(stage);
      const warmBefore = drawing ? this.di.keepWarmSent : 0;
      if (drawing) this.di.keepWarm(true);
      try {
        await this.stage(stage);
      } finally {
        if (drawing) this.di.keepWarm(false);
      }
      const warmed = drawing ? this.di.keepWarmSent - warmBefore : 0;
      if (warmed) this.log(`  ♨ kept the RunPod worker warm with ${warmed} tiny image${warmed === 1 ? "" : "s"} while the last reviews ran`);
      this.log(`✓ ${n} ${stage} done in ${fmtTime(Date.now() - ts)}`);
    }
    this.summary(Date.now() - t0);
    return this.project.has(OUTPUT.render) ? this.project.p(OUTPUT.render) : null;
  }

  /**
   * "Add animations" switched on for a film whose panels are done (or a clip failed last time): reopen the panels
   * stage, which skips every accepted panel and only makes the missing clips. Switched off: re-edit without them.
   */
  private async syncAnimations(toIdx: number) {
    const p = this.project;
    if (toIdx < STAGES.indexOf("panels") || !p.has(OUTPUT.panels)) return;
    if (this.cfg.animate) {
      const m = p.has(ANIM_MANIFEST) ? await p.readJson<Animations>(ANIM_MANIFEST).catch(() => null) : null;
      if (m && !m.failed.length) return;
      await p.remove(OUTPUT.panels);
      await p.remove(OUTPUT.timeline);
      await p.remove(OUTPUT.render);
      this.log(m ? `  🎞 retrying ${m.failed.length} animation${m.failed.length === 1 ? "" : "s"} that failed last time` : "  🎞 adding animations to the finished panels");
      return;
    }
    if (!p.has(OUTPUT.timeline)) return;
    const tl = await p.readJson<Timeline>(OUTPUT.timeline).catch(() => null);
    if (tl?.shots.some((s) => s.video)) {
      await p.remove(OUTPUT.timeline);
      await p.remove(OUTPUT.render);
      this.log("  🎞 animations are off: re-editing the film without them");
    }
  }

  /** Delete a stage's output and everything that depends on it (see DEPENDS_ON). */
  async invalidate(stage: Stage) {
    for (const s of downstreamOf(stage)) {
      await this.project.remove(OUTPUT[s]);
      if (s === "music") {
        await this.project.remove("audio/music.mp3");
        await this.project.remove("audio/music.wav");
        await this.project.remove("audio/score");
      }
      if (s === "cast") await this.project.remove("characters");
      if (s === "world") await this.project.remove("locations");
      if (s === "panels") await this.project.remove("shots");
      // only the narration clips: the score lives in audio/ too and is its own stage
      if (s === "narrate") for (const f of await this.project.list("audio")) if (/^shot_.*\.wav$/.test(f)) await this.project.remove(`audio/${f}`);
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
    // Never leave an old successful timeline/render available if this replacement fails.
    await this.project.remove(OUTPUT.timeline);
    await this.project.remove(OUTPUT.render);
    await this.project.remove(OUTPUT.panels);
    await this.project.remove(`shots/${id}.png`);
    await this.project.remove(`shots/.qa/${id}.json`);
    // its clip was made from the old panel
    await this.project.remove(`${ANIM_DIR}/${id}.mp4`);
    await this.project.remove(`${ANIM_DIR}/${id}.last.png`);
    const accepted = await this.drawShot(shot, await this.panelContext());
    if (!accepted) {
      await this.project.remove(OUTPUT.panels);
      throw new Error("Image generation or QA unavailable for " + id + "; no unverified panel was accepted.");
    }
    // an animated shot gets its clip again from the panels stage on the next run (shots/.done is gone)
    if (this.cfg.qa) this.log(`  🔎 art check: ${qaLine(this.stats.qa)}`);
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

  /**
   * The script the film is made from: the author's text, optionally rewritten for retention and with a sharpened hook.
   * The author's text stays in script.original.txt; script.rewrite.json says which rewrites were applied, so changing
   * either setting redoes them from the original (and turning both off restores it).
   */
  private async prepareScript() {
    const p = this.project;
    const want = { retention: this.cfg.retentionRewrite, hook: this.cfg.hookRewrite };
    const did: { retention: boolean; hook: boolean } = p.has("script.rewrite.json")
      ? await p.readJson("script.rewrite.json")
      : { retention: p.has("script.original.txt"), hook: false }; // projects from before: script.original.txt meant the retention rewrite
    if (did.retention === want.retention && did.hook === want.hook) return;
    const original = p.has("script.original.txt") ? await p.readText("script.original.txt") : await p.readText("script.txt");
    if (!want.retention && !want.hook) {
      await p.write("script.txt", original);
      await p.remove("script.original.txt");
      await p.remove("script.rewrite.json");
      this.log("  restored the original script");
      return;
    }
    if (!p.has("script.original.txt")) await p.write("script.original.txt", original);
    let text = original.trim();
    if (want.retention) {
      text = await rewriteForRetention(this.di, text);
      this.log(`  script rewritten for retention (original kept in script.original.txt)`);
    }
    if (want.hook) {
      const h = await sharpenHook(this.di, text);
      text = h.script;
      this.log(h.changed ? `  🪝 hook: "${h.before}" → "${h.after}"` : `  🪝 hook: the first line already hooks, kept: "${h.before}"`);
    }
    await p.write("script.txt", text + "\n");
    await p.writeJson("script.rewrite.json", want);
  }

  private async stage(stage: Stage) {
    const p = this.project;
    switch (stage) {
      case "analyze": {
        await this.prepareScript();
        const { bible, uncast } = await analyzeStory(this.di, await p.readText("script.txt"));
        await p.writeJson("story-bible.json", bible);
        this.log(`  📖 "${bible.title}" · ${bible.genre} · ${bible.tone}`);
        this.log(`     arc: ${bible.emotionalArc.join(" → ")} · narrator: ${bible.narrator.persona} (${bible.narrator.gender})`);
        for (const c of bible.characters) this.log(`  👤 ${c.name} (${c.role}${c.age ? `, ${c.age}` : ""}): ${clip(`${c.appearance}${c.outfit ? `; ${c.outfit}` : ""}`, 110)}`);
        for (const l of bible.locations) this.log(`  📍 ${l.name}: ${clip(l.description, 100)}`);
        for (const c of uncast) this.log(`  👻 ${c.name}: no fixed look to draw a portrait from, so not cast; drawn per shot from the script`);
        break;
      }
      case "style": {
        const style = await directArt(this.di, await this.bible(), this.cfg.styleHint, this.cfg.artStyle);
        await p.writeJson("style.json", style);
        this.log(`  🎨 ${style.name} · ${getArtStyle(style.artStyle).label} · ${style.colorMode}${style.accentColor ? ` (${style.accentColor})` : ""}`);
        this.log(`     ${clip([style.lineWork, style.shading, style.lighting].filter(Boolean).join(" · "), 140)}`);
        this.log(`     prompt prefix: ${clip(style.promptPrefix, 160)}`);
        break;
      }
      case "cast": {
        // the backgrounds don't depend on the cast: draw them in the same queue, so the GPU has work while portraits are reviewed
        const worldToo = !p.has(OUTPUT.world);
        if (worldToo) this.log("  drawing the backgrounds alongside, in the same queue");
        const [cast, world] = await Promise.all([
          castCharacters(this.di, p, await this.bible(), await this.style(), this.cfg, this.log),
          worldToo ? buildWorld(this.di, p, await this.bible(), await this.style(), this.cfg, this.log) : Promise.resolve(null),
        ]);
        await p.writeJson("cast.json", cast);
        this.log(`  ${cast.characters.length} character portraits ready: ${cast.characters.map((c) => c.name).join(", ") || "none"}`);
        if (world) {
          await p.writeJson("world.json", world);
          this.log(`  ${world.locations.length} location references ready`);
        }
        break;
      }
      case "world": {
        const world = await buildWorld(this.di, p, await this.bible(), await this.style(), this.cfg, this.log);
        await p.writeJson("world.json", world);
        this.log(`  ${world.locations.length} location references ready`);
        break;
      }
      case "storyboard": {
        const board = await storyboard(this.di, await p.readText("script.txt"), await this.bible(), await this.style(), {
          targetSeconds: this.cfg.targetSeconds,
          pacing: this.cfg.pacing,
          maxShots: this.cfg.maxShots,
          speechSpeed: this.cfg.speechSpeed,
        }, this.log);
        await p.writeJson("storyboard.json", board);
        const roles = board.shots.reduce<Record<string, number>>((m, s) => ((m[s.loop] = (m[s.loop] ?? 0) + 1), m), {});
        this.log(`  🎞 ${board.shots.length} shots (${this.cfg.pacing} pacing) · loops: ${Object.entries(roles).map(([k, v]) => `${k} ${v}`).join(", ")}`);
        const icon: Record<string, string> = { hook: "🪝", open: "❓", closeOpen: "↻", close: "✔", cliffhanger: "⏸", beat: "·" };
        for (const s of board.shots) {
          this.log(`  ${s.id.replace("shot_", "#")} ${icon[s.loop] ?? "·"} ${s.loop.padEnd(11)} ${s.shotType} · ${s.camera}${s.characters.length ? ` · 👤 ${s.characters.join(", ")}` : ""}`);
          this.log(`       ${s.narration ? `"${clip(s.narration, 70)}"` : "(silent)"}${s.question ? `  ? ${clip(s.question, 50)}` : ""}`);
        }
        const hook = hookLine(board.shots[0]);
        this.log(hook ? `  🪝 hook text on the first image: "${hook}"` : "  ⚠ no hook text for the first image");
        break;
      }
      case "panels": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const ctx = await this.panelContext();
        if (this.cfg.qa) this.log(`  art check on: ${shortModel(this.cfg.qaModel)}, ${this.cfg.qaRetries} redraws per repair round; automatically continue until accepted (Stop to cancel)`);
        let done = 0;
        const pending = (await Promise.all(board.shots.map(async (shot) => ({ shot, accepted: await this.panelAccepted(shot) })))).filter((s) => !s.accepted).map((s) => s.shot);
        const todo = pending.length;
        const blocked: string[] = [];
        const before = { ...this.stats.qa, belowStandard: [...this.stats.qa.belowStandard], reasons: { ...this.stats.qa.reasons } };
        // On RunPod every panel is queued at once: the GPU draws the next one while earlier ones are reviewed
        let stopped = false;
        await pool(pending, this.cfg.panelConcurrency ?? this.cfg.concurrency, async (shot) => {
          if (this.stopRequested || stopped) return;
          this.log(`  ✏ ${shot.id}: ${clip(shot.visual, 90)}`);
          try {
            const accepted = await this.drawShot(shot, ctx, true);
            if (!accepted) blocked.push(shot.id);
            this.log(`  ▣ ${shot.id} ${accepted ? "accepted" : "service unavailable"} (${++done}/${todo})`);
          } catch (e) {
            // Let other in-flight workers settle before Studio marks the job stopped.
            if (!(e instanceof StoppedError)) throw e;
            stopped = true;
          }
        });
        if (this.cfg.qa) {
          const q = this.stats.qa;
          const stage: QAStats = {
            panels: q.panels - before.panels,
            passedFirst: q.passedFirst - before.passedFirst,
            rejected: q.rejected - before.rejected,
            redraws: q.redraws - before.redraws,
            fixed: q.fixed - before.fixed,
            belowStandard: q.belowStandard.slice(before.belowStandard.length),
            unchecked: q.unchecked - before.unchecked,
            reasons: Object.fromEntries(Object.entries(q.reasons).map(([k, n]) => [k, n - (before.reasons[k] ?? 0)]).filter(([, n]) => (n as number) > 0)),
          };
          this.log(`  🔎 art check: ${qaLine(stage)}`);
          await p.writeJson("shots/.qa/summary.json", stage);
        }
        if (stopped || this.stopRequested) throw new StoppedError();
        if (blocked.length) {
          await p.remove(OUTPUT.timeline);
          await p.remove(OUTPUT.render);
          throw new Error("Image generation or QA unavailable for " + blocked.sort().join(", ") + "; no unverified panel was accepted.");
        }
        // right after the panels, while the GPU is ours: a few of them become short clips
        if (this.cfg.animate) {
          await animateShots(this.di, p, board.shots, await this.style().catch(() => null), this.cfg, this.log, () => this.stopRequested);
          if (this.stopRequested) throw new StoppedError();
        }
        await p.write("shots/.done", new Date().toISOString());
        break;
      }
      case "narrate": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const bible = await this.bible();
        const clips = await pool(board.shots, this.cfg.concurrency, (shot) => this.narrateShot(shot, bible));
        await p.writeJson("narration.json", clips);
        const spoken = clips.filter((c) => c.file);
        this.log(`  🎙 voice ${this.cfg.voice} · ${spoken.length} clips · ${spoken.reduce((a, c) => a + c.duration, 0).toFixed(1)}s of narration`);
        break;
      }
      case "timeline": {
        const board = await p.readJson<Storyboard>("storyboard.json");
        const clips = await p.readJson<NarrationClip[]>("narration.json");
        const anim = this.cfg.animate && p.has(ANIM_MANIFEST) ? await p.readJson<Animations>(ANIM_MANIFEST).catch(() => null) : null;
        const tl = editTimeline(p.id, board, clips, this.cfg, {
          bible: await this.bible().catch(() => null),
          style: await this.style().catch(() => null),
          script: await p.readText("script.txt"),
          animations: anim?.clips.filter((c) => p.has(c.file) && p.has(c.hold)),
        });
        await p.writeJson("timeline.json", tl);
        this.log(`  ⏱ ${tl.shots.length} shots · ${tl.duration.toFixed(1)}s · ${getArtStyle(tl.artStyle).label} texture`);
        for (const s of tl.shots) {
          const at = `${Math.floor(s.start / 60)}:${(s.start % 60).toFixed(1).padStart(4, "0")}`;
          this.log(`  ${at} ${s.id.replace("shot_", "#")} ${s.duration.toFixed(1)}s · ${s.transition} → ${s.camera}${s.effects.length ? ` · fx ${s.effects.join(", ")}` : ""}${s.video ? ` · 🎞 ${s.videoSeconds?.toFixed(1)}s clip` : ""}`);
        }
        break;
      }
      case "music": {
        const m = await this.makeMusic();
        await p.writeJson("music.json", m);
        if (m.file && m.mode === "ai") this.log(`  🎵 score saved: ${m.file}${m.mood ? ` · ${m.mood}` : ""}`);
        break;
      }
      case "render": {
        const tl = await p.readJson<Timeline>("timeline.json");
        tl.music = await this.musicTrack();
        this.log(`  ${tl.shots.length} shots · ${tl.duration.toFixed(1)}s · ${tl.width}×${tl.height} @ ${tl.fps}fps · music ${tl.music ? "on" : "off"} · captions ${this.cfg.captions ? "on" : "off"}`);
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
        if (tl.shots.some((s) => s.video)) this.log("  ⚠ the ffmpeg renderer shows animated shots as stills: animations play with Remotion");
        const out = await renderTimeline(p, tl, {
          motion: getArtStyle(tl.artStyle).stepped ? "stepped" : this.cfg.motion,
          captions: this.cfg.captions,
          titleCard: this.cfg.titleCard,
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

  private async panelAccepted(shot: Shot): Promise<boolean> {
    if (!this.project.has(`shots/${shot.id}.png`)) return false;
    if (!this.cfg.qa) return true;
    try {
      const report = await this.project.readJson<QAReport>(`shots/.qa/${shot.id}.json`);
      return report.version === requiredPanelVersion(shot) && report.passed === true && report.attempts.some((a) => a.attempt === report.chosen && a.review?.pass && a.review.criteria && (requiredPanelVersion(shot) === 2 || a.review.hookCriteria));
    } catch { return false; }
  }

  /** Draw one panel, through the continuity supervisor when QA is on. */
  private async drawShot(shot: Shot, ctx: PanelContext, recheck = false): Promise<boolean> {
    if (this.cfg.qa) {
      const report = await drawPanelUntilAccepted(ctx, shot, { recheck, shouldStop: () => this.stopRequested });
      this.countQA(report);
      return report.passed || Boolean(report.bestOf);
    }
    await drawPanelWith(ctx, shot);
    return true;
  }

  private countQA(r: QAReport) {
    const q = this.stats.qa;
    q.panels++;
    q.redraws += r.attempts.length - 1;
    const failed = r.attempts.filter((a) => a.review && !a.review.pass);
    q.rejected += failed.length;
    for (const a of failed) for (const i of a.review!.issues.length ? a.review!.issues : ["low_score"]) q.reasons[i] = (q.reasons[i] ?? 0) + 1;
    const first = r.attempts[0]!;
    if (r.attempts.some((a) => !a.review)) q.unchecked++;
    if (first.review?.pass) q.passedFirst++;
    else if (r.passed) q.fixed++;
    if (!r.passed) q.belowStandard.push(r.shotId);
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
    if (this.cfg.musicMode === "library") {
      const picked = await this.pickFromLibrary();
      if (picked) return picked;
    }
    const tl = await p.readJson<Timeline>("timeline.json");
    const acts = planActs(tl.duration, tl.shots.map((s) => s.start));
    if (acts.length > 1) return this.makeActs(tl, acts);
    const brief = await scoreFilm(this.di, await this.bible(), await this.style(), await p.readJson<Storyboard>("storyboard.json"), tl.duration, this.cfg.musicHint);
    this.log(`  score: ${brief.prompt}`);
    // a few seconds longer than the film so the end fade never hits the loop point
    const audio = await this.di.generateMusic(brief.prompt, Math.min(240, Math.ceil(tl.duration) + 6), "score");
    const rel = `audio/music.${audio.subarray(0, 4).toString("ascii") === "RIFF" ? "wav" : "mp3"}`;
    await p.write(rel, audio);
    await this.saveToLibrary(audio, brief.prompt, brief.mood, brief.bpm);
    return { mode: "ai", file: rel, prompt: brief.prompt, mood: brief.mood };
  }

  /** Library mode: the music supervisor picks a track; it is copied into the project so the film stays self-contained. */
  private async pickFromLibrary(): Promise<MusicInfo | null> {
    const lib = new MusicLibrary(this.cfg.musicLibrary);
    const tracks = await lib.list();
    if (!tracks.length) {
      this.log(`  ⚠ music library is empty (${this.cfg.musicLibrary}); making an AI score instead (it will be saved to the library)`);
      return null;
    }
    const p = this.project;
    const board = p.has("storyboard.json") ? await p.readJson<Storyboard>("storyboard.json") : null;
    const { track, reason, by } = await pickTrack(this.di, tracks, await this.bible(), await this.style(), board, this.cfg.musicHint);
    const rel = `audio/music${path.extname(track.file)}`;
    await p.write(rel, await fs.readFile(lib.path(track)));
    this.log(`  🎵 from your library (${tracks.length} tracks): "${track.title}" · ${track.mood || track.tags.slice(0, 4).join(", ")} · ${by === "llm" ? reason : "picked by label match"}`);
    return { mode: "library", file: rel, prompt: track.prompt, mood: track.mood, track: { id: track.id, title: track.title, reason } };
  }

  /** Every new AI score also lands in the music library, labelled, so later films can reuse it for free. */
  private async saveToLibrary(audio: Buffer, prompt: string, mood: string, bpm?: number) {
    if (!this.cfg.saveScoresToLibrary) return;
    try {
      const bible = await this.bible();
      const raw = [bible.genre, bible.tone, ...(bible.themes ?? []), mood].map((x) => String(x ?? "").toLowerCase());
      const tags = raw.flatMap((x) => x.split(/[,;/]| and /)).map((x) => x.trim()).filter((x) => x && x.length < 30);
      const t = await new MusicLibrary(this.cfg.musicLibrary).add(audio, { title: `${bible.title} score`, mood, tags, bpm, prompt, source: "film" });
      this.log(`  💾 saved to your music library as "${t.title}" (${t.id})`);
    } catch (e) {
      this.log(`  ⚠ could not save the score to the music library: ${(e as Error).message}`);
    }
  }

  /** Long films: one brief per act (same palette), one piece per act, crossfaded into one track. */
  private async makeActs(tl: Timeline, acts: { start: number; end: number }[]): Promise<MusicInfo> {
    const p = this.project;
    this.log(`  long film (${fmtTime(tl.duration * 1000)}): scoring in ${acts.length} acts`);
    const board = await p.readJson<Storyboard>("storyboard.json");
    const briefs = await scoreActs(this.di, await this.bible(), await this.style(), board, tl, acts, this.cfg.musicHint);
    const out: NonNullable<MusicInfo["acts"]> = [];
    for (let i = 0; i < acts.length; i++) {
      const b = briefs[i]!;
      this.log(`  act ${i + 1}/${acts.length} (${Math.round(acts[i]!.start)}s–${Math.round(acts[i]!.end)}s): ${b.prompt}`);
      const audio = await this.di.generateMusic(b.prompt, actRequestSeconds(acts, i), `score act ${i + 1}`);
      const rel = `audio/score/act_${i + 1}.${audio.subarray(0, 4).toString("ascii") === "RIFF" ? "wav" : "mp3"}`;
      await p.write(rel, audio);
      out.push({ ...acts[i]!, prompt: b.prompt, mood: b.mood, file: rel });
    }
    await joinActs(out.map((a) => p.p(a.file)), p.p("audio/music.wav"));
    return { mode: "ai", file: "audio/music.wav", prompt: out.map((a) => a.prompt).join(" | "), mood: out.map((a) => a.mood).join(" → "), acts: out };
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
      await this.project.write(rel, await this.di.speak(shot.narration, shot.id));
    }
    return { shotId: shot.id, file: rel, duration: await mediaDuration(this.project.p(rel)) };
  }

  bible = () => this.project.readJson<StoryBible>("story-bible.json");
  style = async () => {
    const saved = await this.project.readJson<Style>("style.json");
    // Legacy projects without an artStyle ID use their project setting, not unconditional manga.
    return { ...saved, artStyle: getArtStyle(saved.artStyle ?? this.cfg.artStyle).id };
  };
  cast = () => this.project.readJson<Cast>("cast.json");
  world = () => this.project.readJson<World>("world.json");

  /** Each stage: done or not, and for the steps that make many files, how many are there (e.g. panels 12/18). */
  async status(): Promise<{ stage: Stage; done: boolean; count?: { done: number; total: number } }[]> {
    const p = this.project;
    const read = async <T>(f: string) => (p.has(f) ? p.readJson<T>(f).catch(() => null) : null);
    const bible = await read<StoryBible>("story-bible.json");
    const board = await read<Storyboard>("storyboard.json");
    const count = (files: string[]) => (files.length ? { done: files.filter((f) => p.has(f)).length, total: files.length } : undefined);
    const counts: Partial<Record<Stage, { done: number; total: number } | undefined>> = {
      cast: bible ? count(bible.characters.map((c) => `characters/${c.id}/master.png`)) : undefined,
      world: bible ? count(bible.locations.map((l) => `locations/${l.id}.png`)) : undefined,
      panels: board ? count(board.shots.map((s) => `shots/${s.id}.png`)) : undefined,
      narrate: board ? count(board.shots.filter((s) => s.narration.trim()).map((s) => `audio/${s.id}.wav`)) : undefined,
    };
    return STAGES.map((s) => ({ stage: s, done: p.has(OUTPUT[s]), ...(counts[s] ? { count: counts[s] } : {}) }));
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

/** Where this film's images are drawn, for the log: "Local PC (http://127.0.0.1:8000)", "RunPod (…)" or "DeepInfra (paid per image)". */
export function imageGenLabel(c: Pick<StorytellerConfig, "imageProvider" | "imageServer" | "imageBaseUrl">) {
  if (c.imageProvider !== "local") return "DeepInfra (paid per image)";
  return `${c.imageServer === "runpod" ? "RunPod" : "Local PC"} (${c.imageBaseUrl || "no URL set"})`;
}

/** Where a new AI score is composed, for the log. */
export function musicGenLabel(c: Pick<StorytellerConfig, "musicProvider" | "musicBaseUrl">) {
  return c.musicProvider === "local" ? `Local PC, ACE-Step 1.5 (${c.musicBaseUrl})` : "DeepInfra (paid per score)";
}
