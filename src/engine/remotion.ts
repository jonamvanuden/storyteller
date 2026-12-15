import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "../project.js";
import type { Timeline } from "../types.js";

export interface RemotionRenderOptions {
  captions: boolean;
  musicVolume: number;
  /** Absolute path, or relative to the project folder. */
  music: string | null;
  titleCard: boolean;
  concurrency?: number | null;
  /** Chrome/Chromium binary. Default: Remotion downloads its own headless shell on first use. */
  browserExecutable?: string | null;
  log: (m: string) => void;
}

/**
 * Renders the timeline with Remotion (React compositions in headless Chrome).
 * The renderer still does not understand the story: it executes timeline.json.
 */
export async function renderWithRemotion(project: Project, tl: Timeline, opts: RemotionRenderOptions): Promise<string> {
  const [{ bundle }, { renderMedia, selectComposition }] = await Promise.all([
    import("@remotion/bundler"),
    import("@remotion/renderer"),
  ]);

  // Stage only what the film needs into a temporary public dir (Remotion copies it into the bundle).
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "storyteller-public-"));
  try {
    const copy = async (rel: string) => {
      const dest = path.join(stage, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(project.p(rel), dest);
    };
    for (const s of tl.shots) {
      await copy(s.image);
      if (s.audio) await copy(s.audio);
      if (s.video) await copy(s.video);
      if (s.hold) await copy(s.hold);
    }
    let music: string | null = null;
    if (opts.music) {
      const abs = path.isAbsolute(opts.music) ? opts.music : project.p(opts.music);
      if (existsSync(abs)) {
        music = `music/track${path.extname(abs) || ".mp3"}`;
        await fs.mkdir(path.join(stage, "music"), { recursive: true });
        await fs.copyFile(abs, path.join(stage, music));
      } else opts.log(`  ⚠ music file not found: ${abs}`);
    }

    // dist: compiled index.js; running from source (tests/dev): index.tsx, which the bundler compiles itself
    const js = fileURLToPath(new URL("../remotion/index.js", import.meta.url));
    const entryPoint = existsSync(js) ? js : js.replace(/\.js$/, ".tsx");
    opts.log("  bundling Remotion composition…");
    const serveUrl = await bundle({
      entryPoint,
      publicDir: stage,
      // ESM-style ".js" import paths must also resolve to the .tsx/.ts sources
      webpackOverride: (c) => ({ ...c, resolve: { ...c.resolve, extensionAlias: { ".js": [".tsx", ".ts", ".js"] } } }),
    });

    const inputProps = { timeline: tl, captions: opts.captions, music, musicVolume: opts.musicVolume, titleCard: opts.titleCard };
    const browserExecutable = opts.browserExecutable ?? null;
    const composition = await selectComposition({ serveUrl, id: "Film", inputProps, browserExecutable });

    await fs.mkdir(project.p("renders"), { recursive: true });
    const out = "renders/film.mp4";
    let lastPct = -10;
    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      crf: 20,
      audioCodec: "aac",
      outputLocation: project.p(out),
      inputProps,
      browserExecutable,
      concurrency: opts.concurrency ?? null,
      onProgress: ({ progress }) => {
        const pct = Math.floor(progress * 100);
        if (pct >= lastPct + 10) {
          lastPct = pct - (pct % 10);
          opts.log(`  rendering ${lastPct}%`);
        }
      },
    });
    return out;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
