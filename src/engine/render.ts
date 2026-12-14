import { promises as fs } from "node:fs";
import path from "node:path";
import type { Project } from "../project.js";
import type { CameraPreset, Timeline, TimelineShot } from "../types.js";
import { ffmpeg } from "./ffmpeg.js";
import { pool } from "../util.js";
import { openingAssAccent, openingAssMotion, openingFontSize, resolveOpener } from "../remotion/opener.js";

export interface RenderOptions {
  motion: "smooth" | "stepped";
  captions: boolean;
  /** Keep the persisted titleCard flag: it now enables only the opening narration. */
  titleCard?: boolean;
  musicVolume: number;
  concurrency: number;
  /** Upscale factor before zoompan; higher = smoother camera, slower render. */
  supersample: number;
  log: (m: string) => void;
}

const VIDEO_ARGS = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"];
const AUDIO_ARGS = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"];

/** The renderer does not understand the story: it just executes the timeline. */
export async function renderTimeline(project: Project, tl: Timeline, opts: RenderOptions): Promise<string> {
  await fs.mkdir(project.p("renders/clips"), { recursive: true });

  await pool(tl.shots, Math.max(1, Math.floor(opts.concurrency / 2) || 1), async (shot) => {
    opts.log(`  rendering ${shot.id} (${shot.duration.toFixed(2)}s, ${shot.camera})`);
    await renderClip(project, tl, shot, opts);
  });

  const list = tl.shots.map((s) => `file 'clips/${s.id}.mp4'`).join("\n");
  await project.write("renders/clips.txt", list + "\n");
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", "clips.txt", "-c", "copy", "joined.mp4"], project.p("renders"));

  const out = "renders/film.mp4";
  const vf: string[] = [];
  if ((opts.captions && tl.shots.some((s) => s.caption)) || (opts.titleCard && resolveOpener(tl))) {
    await project.write("renders/captions.ass", buildAss(tl, opts));
    vf.push("subtitles=captions.ass");
  }

  const args: string[] = ["-i", "joined.mp4"];
  if (tl.music) args.push("-stream_loop", "-1", "-i", await absolute(project, tl.music));

  if (!vf.length && !tl.music) {
    await fs.rename(project.p("renders/joined.mp4"), project.p(out));
    return out;
  }

  const graph: string[] = [];
  if (vf.length) graph.push(`[0:v]${vf.join(",")}[v]`);
  if (tl.music) {
    const fadeStart = Math.max(0, tl.duration - 2.5);
    graph.push(
      `[0:a]asplit=2[narr][sc]`,
      `[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=${opts.musicVolume},afade=t=in:d=1.5,afade=t=out:st=${fadeStart}:d=2.5[m]`,
      `[m][sc]sidechaincompress=threshold=0.03:ratio=10:attack=15:release=400[duck]`,
      `[narr][duck]amix=inputs=2:duration=first:normalize=0[a]`,
    );
  }
  args.push("-filter_complex", graph.join(";"));
  args.push("-map", vf.length ? "[v]" : "0:v", "-map", tl.music ? "[a]" : "0:a");
  args.push(...(vf.length ? VIDEO_ARGS : ["-c:v", "copy"]), ...AUDIO_ARGS, "-t", String(tl.duration), "-movflags", "+faststart", "film.mp4");
  await ffmpeg(args, project.p("renders"));
  await fs.rm(project.p("renders/joined.mp4"), { force: true });
  return out;
}

async function absolute(project: Project, file: string) {
  return path.isAbsolute(file) ? file : path.resolve(project.dir, file);
}

export async function renderClip(project: Project, tl: Timeline, shot: TimelineShot, opts: RenderOptions) {
  const { width: W, height: H, fps } = tl;
  const frames = Math.max(1, Math.round(shot.duration * fps));
  const ss = opts.supersample;
  // Single input frame: scaling runs once, zoompan (d=frames) emits every output frame.
  const args = ["-i", project.p(shot.image)];
  if (shot.audio) args.push("-i", project.p(shot.audio));
  else args.push("-f", "lavfi", "-t", String(shot.duration), "-i", "anullsrc=r=48000:cl=stereo");

  const vf = [
    `scale=${W * ss}:${H * ss}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${W * ss}:${H * ss}`,
    "setsar=1",
    zoompan(shot.camera, shot.effects.includes("shake"), frames, W, H, fps, opts.motion),
    ...effectFilters(shot, fps),
    "format=yuv420p",
  ];
  const af = `aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${shot.duration}`;
  await ffmpeg([
    ...args,
    "-filter_complex", `[0:v]${vf.join(",")}[v];[1:a]${af}[a]`,
    "-map", "[v]", "-map", "[a]",
    "-frames:v", String(frames), "-t", String(shot.duration), "-r", String(fps),
    ...VIDEO_ARGS, ...AUDIO_ARGS,
    project.p(`renders/clips/${shot.id}.mp4`),
  ]);
}

/** Camera presets as zoompan expressions. `p` runs 0→1 over the shot. */
export function zoompan(
  preset: CameraPreset,
  shake: boolean,
  frames: number,
  W: number,
  H: number,
  fps: number,
  motion: "smooth" | "stepped",
) {
  const last = Math.max(1, frames - 1);
  const step = Math.max(1, Math.round(fps / 6));
  const p = motion === "stepped" ? `(floor(on/${step})*${step}/${last})` : `(on/${last})`;
  const cx = "(iw-iw/zoom)/2";
  const cy = "(ih-ih/zoom)/2";
  let z = "1";
  let x = cx;
  let y = cy;
  switch (preset) {
    case "static":
      z = "1.02";
      break;
    case "slowPushIn":
      z = `1+0.12*${p}`;
      break;
    case "slowPullOut":
      z = `1.12-0.12*${p}`;
      break;
    case "panLeft":
      z = "1.18";
      x = `(iw-iw/zoom)*(1-${p})`;
      break;
    case "panRight":
      z = "1.18";
      x = `(iw-iw/zoom)*${p}`;
      break;
    case "panUp":
      z = "1.18";
      y = `(ih-ih/zoom)*(1-${p})`;
      break;
    case "panDown":
      z = "1.18";
      y = `(ih-ih/zoom)*${p}`;
      break;
    case "impactZoom":
      z = `1+0.28*min(1,${p}*7)`;
      break;
    case "shake":
      z = "1.08";
      shake = true;
      break;
    case "crashZoom":
      z = `1+0.4*min(1,${p}*5)`;
      break;
    case "dutchTilt":
      z = `1.05+0.1*${p}`;
      break;
    case "drift":
      z = `1.04+0.03*${p}`;
      x = `(iw-iw/zoom)*(0.4+0.2*${p})`;
      break;
  }
  if (shake) {
    const amp = `(iw/zoom)*0.012*(1-0.7*${p})`;
    x = `${x}+${amp}*sin(on*2.9)`;
    y = `${y}+${amp}*cos(on*3.7)`;
    if (z === "1") z = "1.06";
  }
  return `zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${W}x${H}:fps=${fps}`;
}

export function effectFilters(shot: TimelineShot, fps: number): string[] {
  const f: string[] = [];
  if (shot.effects.includes("flashback")) f.push("eq=contrast=0.82:brightness=0.06", "gblur=sigma=0.7", "vignette=PI/4");
  if (shot.effects.includes("vignette") && !shot.effects.includes("flashback")) f.push("vignette=PI/5");
  if (shot.effects.includes("grain")) f.push("noise=alls=9:allf=t");
  const first = shot.start === 0;
  if (!first && shot.effects.includes("flash")) f.push("fade=t=in:st=0:d=0.3:color=white");
  if (!first && shot.transition === "flash" && !shot.effects.includes("flash")) f.push("fade=t=in:st=0:d=0.25:color=white");
  if (shot.transition === "fade") {
    const d = Math.min(0.4, shot.duration / 4);
    if (!first) f.push(`fade=t=in:st=0:d=${d}`);
    f.push(`fade=t=out:st=${Math.max(0, shot.duration - d).toFixed(3)}:d=${d}`);
  }
  void fps;
  return f;
}

export function buildAss(tl: Timeline, opts: Pick<RenderOptions, "captions" | "titleCard"> = { captions: true }): string {
  const opener = opts.titleCard ? resolveOpener(tl) : undefined;
  const openingSize = openingFontSize(tl.width, tl.height, opener ?? "");
  const size = Math.round(Math.min(tl.width, tl.height) * 0.052);
  const marginV = Math.round(tl.height * (tl.height > tl.width ? 0.16 : 0.08));
  const marginH = Math.round(tl.width * 0.08);
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: ${tl.width}
PlayResY: ${tl.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Narrator,DejaVu Sans,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,${Math.max(3, Math.round(size / 9))},0,2,${marginH},${marginH},${marginV},1
Style: Opening,DejaVu Sans,${openingSize},&H00FFFFFF,&H00FFFFFF,&H000B0B0B,${openingAssAccent(tl.accentColor)},-1,0,0,0,100,100,0,0,3,${Math.max(3, Math.round(openingSize * 0.22))},0,8,${Math.round(tl.width * 0.12)},${Math.round(tl.width * 0.12)},${Math.round(tl.height * 0.06)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const lines: string[] = [];
  if (opener && tl.shots[0]) {
    // Match the first clip's rounded frame count. Round down to ASS centiseconds so
    // the opening event can never leak onto the first frame of shot 2.
    const firstFrames = Math.max(1, Math.round(tl.shots[0].duration * tl.fps));
    const end = Math.floor(firstFrames * 100 / tl.fps + 1e-8) / 100;
    const animation = openingAssMotion(end * 1000, Math.max(4, Math.round(openingSize * 0.22)));
    lines.push(`Dialogue: 0,0:00:00.00,${assTime(end)},Opening,,0,0,0,,${animation}${assText(opener.toUpperCase())}`);
  }
  if (opts.captions) {
    tl.shots.forEach((s, i) => {
      if (!s.caption || (opts.titleCard && i === 0)) return;
      lines.push(`Dialogue: 0,${assTime(s.start + 0.05)},${assTime(s.start + s.duration - 0.1)},Narrator,,0,0,0,,${assText(s.caption)}`);
    });
  }
  return head + lines.join("\n") + "\n";
}

function assText(text: string) {
  return text.replace(/\r?\n/g, " ").replace(/[{}]/g, "");
}

function assTime(t: number) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}
