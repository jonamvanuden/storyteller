#!/usr/bin/env node
import { parseArgs } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Production, STAGES, type Stage } from "./pipeline.js";
import type { StorytellerConfig } from "./config.js";
import { loadEnv } from "./env.js";
import { ART_STYLES } from "./styles.js";

const envFile = loadEnv();

const HELP = `storyteller — script in, narrated manga film out (DeepInfra + ffmpeg)

Usage
  storyteller studio [--port 4321] [--projects ./projects]       web studio in your browser (--no-open)
  storyteller make <script.txt> [-o projects/<name>] [options]   create a project and run everything
  storyteller run <project> [--from <stage>] [--to <stage>]      resume / re-run stages
  storyteller shot <project> <n|shot_id> [--voice-too]           redraw one shot, re-edit and re-render
  storyteller render <project>                                   re-render from timeline.json (no API calls)
  storyteller status <project>

Stages: ${STAGES.join(" → ")}

Options
  --quality low|medium|high  model set: low = fast drafts, medium = balanced (default), high = FLUX.2 Klein 4B + strict art check
  --art-style <id>         manga (default) | stick | comic | anime | storybook | noir | pixel | custom
  --style "<details>"      style details, e.g. "black and white with red accents" (required for custom)
  --music <file>           use your own background track instead of the AI score
  --music-hint "<style>"   steer the AI score, e.g. "lo-fi piano" or "taiko drums and dark synths"
  --no-music               no background music
  --music-volume <0-1>     default 0.35
  --voice <id>             Kokoro voice (am_michael, af_heart, bm_george, ...); default auto
  --speed <n>              narration speed, default 1
  --landscape | --square   default is vertical 1080x1920
  --seconds <n>            rough target length for the storyboard
  --pacing slow|normal|fast  cutting rhythm: ~7s / ~4.5s (default) / ~2.8s per shot
  --max-shots <n>          hard cap on the number of shots
  --rewrite                rewrite the script into hook / open-loop / cliffhanger format first (original kept)
  --engine ffmpeg          simple fast renderer instead of Remotion (default: remotion)
  --no-title               no title stamp at the start
  --stepped                limited-animation "manga" camera (ffmpeg engine)
  --no-captions            don't burn narration captions
  --no-qa                  skip the continuity supervisor (vision check + redraw of off-style panels)
  --qa-retries <n>         redraws per failed panel, default 2
  --concurrency <n>        parallel API calls, default 3
  --local-images           draw images on your own OpenAI-compatible image server (STORYTELLER_IMAGE_URL, default http://127.0.0.1:8000)
  --image-url <url>        image server URL (implies --local-images)
  --llm <model> --image-model <model> --edit-model <model|none> --tts <model> --music-model <model>

Env: DEEPINFRA_API_KEY (required for generation stages), read from the shell or a .env file
     in the current folder (see .env.example).`;

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      quality: { type: "string", short: "q" },
      from: { type: "string" },
      to: { type: "string" },
      style: { type: "string" },
      "art-style": { type: "string" },
      music: { type: "string" },
      "music-volume": { type: "string" },
      "music-hint": { type: "string" },
      "no-music": { type: "boolean" },
      voice: { type: "string" },
      speed: { type: "string" },
      landscape: { type: "boolean" },
      square: { type: "boolean" },
      seconds: { type: "string" },
      pacing: { type: "string" },
      "max-shots": { type: "string" },
      rewrite: { type: "boolean" },
      stepped: { type: "boolean" },
      engine: { type: "string" },
      "no-title": { type: "boolean" },
      "no-captions": { type: "boolean" },
      "no-qa": { type: "boolean" },
      "qa-retries": { type: "string" },
      concurrency: { type: "string" },
      llm: { type: "string" },
      "image-model": { type: "string" },
      "local-images": { type: "boolean" },
      "image-url": { type: "string" },
      "edit-model": { type: "string" },
      tts: { type: "string" },
      "music-model": { type: "string" },
      "voice-too": { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      projects: { type: "string" },
      "no-open": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, target, extra] = positionals;
  if (cmd === "studio") return studio(v);
  if (v.help || !cmd || !target) {
    console.log(HELP);
    process.exit(cmd ? 1 : 0);
  }

  const dims = v.landscape ? { width: 1920, height: 1080 } : v.square ? { width: 1080, height: 1080 } : {};
  const cfg: Partial<StorytellerConfig> = {
    ...dims,
    styleHint: v.style ?? null,
    artStyle: v["art-style"] && ART_STYLES[v["art-style"]] ? v["art-style"] : undefined,
    quality: v.quality === "low" || v.quality === "medium" || v.quality === "high" ? v.quality : undefined,
    music: v.music ? path.resolve(v.music) : undefined,
    musicVolume: num(v["music-volume"]),
    musicHint: v["music-hint"],
    musicMode: v["no-music"] ? "none" : v.music ? "file" : undefined,
    voice: v.voice,
    speechSpeed: num(v.speed),
    targetSeconds: num(v.seconds) ?? null,
    pacing: v.pacing === "slow" || v.pacing === "normal" || v.pacing === "fast" ? v.pacing : undefined,
    maxShots: num(v["max-shots"]),
    retentionRewrite: v.rewrite ? true : undefined,
    motion: v.stepped ? "stepped" : undefined,
    engine: v.engine === "ffmpeg" || v.engine === "remotion" ? v.engine : undefined,
    titleCard: v["no-title"] ? false : undefined,
    captions: v["no-captions"] ? false : undefined,
    qa: v["no-qa"] ? false : undefined,
    qaRetries: num(v["qa-retries"]),
    concurrency: num(v.concurrency),
    llmModel: v.llm,
    imageModel: v["image-model"],
    imageProvider: v["local-images"] || v["image-url"] ? "local" : undefined,
    imageBaseUrl: v["image-url"],
    editModel: v["edit-model"] === "none" ? "" : v["edit-model"],
    ttsModel: v.tts,
    musicModel: v["music-model"],
  };
  const stage = (s?: string) => {
    if (s && !STAGES.includes(s as Stage)) throw new Error(`unknown stage "${s}" (${STAGES.join(", ")})`);
    return s as Stage | undefined;
  };

  switch (cmd) {
    case "make": {
      if (!existsSync(target)) throw new Error(`script not found: ${target}`);
      const dir = v.out ?? path.join("projects", slug(path.basename(target, path.extname(target))));
      const prod = existsSync(path.join(dir, "script.txt"))
        ? new Production(dir, cfg)
        : await Production.create(dir, readFileSync(target, "utf8"), cfg);
      const out = await prod.run({ from: stage(v.from), to: stage(v.to) });
      if (out) console.log(`\nDone: ${out}`);
      break;
    }
    case "run": {
      const out = await new Production(target, cfg).run({ from: stage(v.from), to: stage(v.to) });
      if (out) console.log(`\nDone: ${out}`);
      break;
    }
    case "shot": {
      if (!extra) throw new Error("which shot? e.g. storyteller shot projects/x 14");
      const out = await new Production(target, cfg).regenerateShot(extra, { narration: v["voice-too"] });
      if (out) console.log(`\nDone: ${out}`);
      break;
    }
    case "render": {
      const out = await new Production(target, cfg).run({ from: "render" });
      if (out) console.log(`\nDone: ${out}`);
      break;
    }
    case "status": {
      for (const s of await new Production(target, cfg).status()) console.log(`${s.done ? "✓" : "·"} ${s.stage}`);
      break;
    }
    default:
      console.log(HELP);
      process.exit(1);
  }
}

async function studio(v: { port?: string; host?: string; projects?: string; "no-open"?: boolean }) {
  const { createStudio } = await import("./web/server.js");
  const s = createStudio({
    projectsDir: v.projects ?? process.env.STORYTELLER_PROJECTS ?? "projects",
    port: Number(v.port ?? process.env.STORYTELLER_PORT ?? 4321),
    host: v.host ?? process.env.STORYTELLER_HOST ?? "127.0.0.1",
  });
  const url = await s.listen();
  console.log(`Storyteller Studio → ${url}`);
  console.log(envFile ? `  env: ${envFile}` : "  env: no .env found (copy .env.example to .env)");
  if (!process.env.DEEPINFRA_API_KEY && !process.env.DEEPINFRA_TOKEN) console.log("  ⚠ DEEPINFRA_API_KEY is not set");
  if (!v["no-open"]) openBrowser(url);
}

function openBrowser(url: string) {
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  import("node:child_process")
    .then(({ spawn }) => spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref())
    .catch(() => {});
}

const num = (s?: string) => (s === undefined ? undefined : Number(s));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "film";

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
