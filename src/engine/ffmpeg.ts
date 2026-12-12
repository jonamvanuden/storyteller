import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}\n${err.slice(-2000)}`)),
    );
  });
}

export const ffmpeg = (args: string[], cwd?: string) =>
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], cwd);

export async function mediaDuration(file: string): Promise<number> {
  const out = await run("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file,
  ]);
  const d = parseFloat(out.trim());
  if (!Number.isFinite(d)) throw new Error(`could not read duration of ${file}`);
  return d;
}

/** Side-by-side reference sheet so one edit call can see several characters + the location. */
export async function composeReferenceSheet(inputs: string[], out: string, height = 768) {
  if (inputs.length === 1) {
    await ffmpeg(["-i", inputs[0]!, "-vf", `scale=-2:${height}`, out]);
    return;
  }
  const args = inputs.flatMap((f) => ["-i", f]);
  const scaled = inputs.map((_, i) => `[${i}:v]scale=-2:${height},setsar=1[s${i}]`).join(";");
  const stack = inputs.map((_, i) => `[s${i}]`).join("") + `hstack=inputs=${inputs.length}[out]`;
  await ffmpeg([...args, "-filter_complex", `${scaled};${stack}`, "-map", "[out]", out]);
}

/** Small JPEG for vision-model checks (keeps token cost low). */
export async function thumbnailJpeg(file: string, maxSide = 768): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `st-thumb-${process.pid}-${Math.random().toString(36).slice(2)}.jpg`);
  try {
    await ffmpeg(["-i", file, "-vf", `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`, "-q:v", "4", "-frames:v", "1", tmp]);
    return await fs.readFile(tmp);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
