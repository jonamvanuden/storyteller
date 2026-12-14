import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "st-fake-"));
// tests never touch your real music library: AI scores get saved here instead
process.env.STORYTELLER_MUSIC_LIBRARY = path.join(tmp, "music-library");

function png(color: string, size = "384x672") {
  const f = path.join(tmp, `${color.replace("#", "")}-${size}.png`);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1", f]);
  return readFileSync(f);
}

function wav(seconds: number) {
  const f = path.join(tmp, `tone-${seconds}.wav`);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=f=220:d=${seconds}`, "-ar", "24000", f]);
  return readFileSync(f);
}

export const SCRIPT = `In 2035, humanity no longer needed to work. At least, that was the promise. Daniel stood outside the factory where his father had worked for thirty years. Today, not a single human was inside.`;

export const BIBLE = {
  title: "The Last Employee",
  logline: "A son faces the empty factory that defined his father's life.",
  genre: "dystopian science fiction",
  setting: "2035",
  tone: "melancholic",
  themes: ["automation", "human dignity"],
  narrator: { persona: "weary", gender: "male" },
  characters: [
    { id: "daniel", name: "Daniel", role: "protagonist", age: 34, personality: "quiet", appearance: "messy dark brown hair, tired deep-set eyes, lean, scar above left eyebrow", outfit: "worn dark industrial jacket" },
    { id: "father", name: "Father", role: "former worker", age: 64, personality: "proud", appearance: "grey crew cut, broad shoulders, weathered face", outfit: "blue overalls" },
  ],
  locations: [
    { id: "automated_factory", name: "Automated factory", description: "vast concrete factory with robotic arms" },
    { id: "industrial_city", name: "Industrial city", description: "grey skyline of smokestacks" },
  ],
  emotionalArc: ["hope", "nostalgia", "disappointment"],
};

export const STYLE = {
  name: "Gritty seinen noir",
  colorMode: "monochrome+accent",
  accentColor: "red",
  lineWork: "heavy brush ink",
  shading: "dense screentones",
  lighting: "hard rim light",
  atmosphere: "oppressive industrial gloom",
  promptPrefix: "manga panel, seinen noir, heavy blacks, dramatic composition",
  avoid: "photorealism, text",
};

export const BOARD = {
  shots: [
    { id: "x", narration: "In 2035, humanity no longer needed to work.", visual: "aerial city", characters: [], location: "industrial_city", shotType: "establishing", camera: "slowPushIn", mood: "eerie calm", effects: ["grain"], transition: "fade", minDuration: 2, hookText: "Who still works here?" },
    { id: "x", narration: "At least, that was the promise.", visual: "propaganda billboard", characters: [], shotType: "insert", camera: "panRight", mood: "unsettling", effects: [], transition: "cut", minDuration: 1.5 },
    { id: "x", narration: "Daniel stood outside the factory", visual: "Daniel from behind, wind", characters: ["daniel", "ghost"], location: "automated_factory", shotType: "wide", camera: "panUp", mood: "lonely", effects: ["vignette"], transition: "cut", minDuration: 2 },
    { id: "x", narration: "where his father had worked for thirty years.", visual: "father at the line, years ago", characters: ["father"], location: "automated_factory", shotType: "medium", camera: "slowPullOut", mood: "nostalgic", effects: ["flashback"], transition: "fade", minDuration: 2 },
    { id: "x", narration: "Today, not a single human was inside.", visual: "robot arms, empty floor", characters: [], location: "automated_factory", shotType: "wide", camera: "impactZoom", mood: "cold", effects: ["flash", "shake"], transition: "cut", minDuration: 2 },
    { id: "x", narration: "", visual: "extreme close-up of Daniel's eyes", characters: ["daniel"], shotType: "extremeCloseup", camera: "static", mood: "grief", effects: [], transition: "cut", minDuration: 1.5 },
  ],
};

export interface Calls {
  chat: string[];
  gen: number;
  edit: number;
  speech: number;
  music: number;
  musicBodies: any[];
  vision: { shot: string; images: number; model: string }[];
  hookPlans: number;
  hookRanks: number[][];
  /** reference checks, as "portrait:<id>" / "location:<id>" */
  refChecks: string[];
  prompts: { kind: "gen" | "edit"; prompt: string }[];
  editModels: string[];
  genModels: string[];
}

/** Scripted reviewer: per shot (or "portrait:<id>" / "location:<id>"), a queue of reviews; anything else passes with 9. */
export type ReviewScript = Record<string, { score: number; issues: string[]; fix?: string; redraw?: string; criteria?: { identity: number; content: number; style: number; anatomy: number; composition: number; storytelling: number }; hookCriteria?: { premise: number; evidence: number; distinctiveness: number; emotionalImpact: number; curiosity: number; thumbnail: number }; visibleEvidence?: string; genericPremise?: boolean; missingPremiseEvidence?: boolean }[]>;

export const SCORE = { prompt: "dark ambient, low strings, sparse piano, 70 bpm, rain texture, instrumental, no vocals, cinematic underscore", mood: "melancholic", bpm: 70 };

export function fakeDeepInfra(opts: { imageDelayMs?: number; imageStatus?: number; rejectEditModel?: string; failEditOnce?: boolean; musicRejectsFullBody?: boolean; reviews?: ReviewScript; visionDown?: boolean } = {}) {
  const calls: Calls = { chat: [], gen: 0, edit: 0, speech: 0, music: 0, musicBodies: [], vision: [], hookPlans: 0, hookRanks: [], refChecks: [], prompts: [], editModels: [], genModels: [] };
  const queues: ReviewScript = JSON.parse(JSON.stringify(opts.reviews ?? {}));
  const imgA = png("#222222");
  const imgB = png("#bbbbbb");
  let editFailed = false;
  const json = (o: unknown, status = 200) =>
    new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/v1/openai/chat/completions")) {
      const body = JSON.parse(String(init!.body));
      if (Array.isArray(body.messages[1]?.content)) {
        if (opts.visionDown) return json({ detail: "model not found" }, 404);
        const parts = body.messages[1].content as any[];
        if (String(parts[0]?.text ?? "").startsWith("HOOK COMPARISON")) {
          const ids = parts.filter((p) => p.type === "text" && /^CANDIDATE \d+$/.test(p.text)).map((p) => Number(p.text.split(" ")[1]));
          calls.hookRanks.push(ids);
          return json({ choices: [{ message: { content: JSON.stringify({ winner: ids.at(-1), reason: "Strongest premise evidence of these eligible images." }) } }] });
        }
        // cast / world references are checked too; tracked apart from the panel checks
        const refCheck = String(parts.find((p) => p.type === "text")?.text ?? "").match(/REFERENCE CHECK (\w+) (\S+?):/);
        if (refCheck) {
          const key = `${refCheck[1]}:${refCheck[2]}`;
          calls.refChecks.push(key);
          const r = queues[key]?.shift() ?? { score: 9, issues: [] };
          return json({ choices: [{ message: { content: JSON.stringify({ notes: "", fix: "", ...r }) } }] });
        }
        const shot = String(parts.find((p) => p.type === "text")?.text ?? "").match(/SHOT (shot_\d+)/)?.[1] ?? "?";
        calls.vision.push({ shot, images: parts.filter((p) => p.type === "image_url").length, model: body.model });
        const r = queues[shot]?.shift() ?? { score: 9, issues: [] };
        return json({ choices: [{ message: { content: JSON.stringify({ notes: "", fix: "", redraw: "", criteria: { identity: 9, content: 9, style: 9, anatomy: 9, composition: 9, storytelling: 9 }, hookCriteria: { premise: 9, evidence: 9, distinctiveness: 9, emotionalImpact: 9, curiosity: 9, thumbnail: 9 }, visibleEvidence: "Visible automated factory machinery replacing human workers.", genericPremise: false, missingPremiseEvidence: false, ...r }) } }] });
      }
      const sys: string = body.messages[0].content;
      if (sys.includes("opening-image director")) {
        calls.hookPlans++;
        const concepts = ["The robotic arm at an abandoned worker station", "A huge automated assembly line replacing workers", "An empty workbench surrounded by active machinery"].map((visual, i) => ({ approach: "concept " + (i + 1), visual: visual + " in dramatic perspective.", evidence: "Machines visibly doing work without people.", characters: [], location: "automated_factory" }));
        return json({ choices: [{ message: { content: JSON.stringify({ concepts }) } }] });
      }
      if (sys.includes("hook editor")) {
        calls.chat.push("hook");
        const orig = String(body.messages[1].content).split('"""')[1]?.trim() ?? "";
        const rest = orig.replace(/^[\s\S]*?[.!?](?=\s|$)/, "").trim();
        const hook = "The factory has been empty for years, but the machines still run.";
        return json({ choices: [{ message: { content: JSON.stringify({ hook, changed: true, script: `${hook} ${rest}` }) } }] });
      }
      if (sys.includes("script doctor")) {
        calls.chat.push("doctor");
        const orig = String(body.messages[1].content).split('"""')[1]?.trim() ?? "";
        return json({ choices: [{ message: { content: JSON.stringify({ script: "Watch closely. " + orig }) } }] });
      }
      if (sys.includes("music supervisor")) {
        // a stand-in for the LLM's taste: pick the horror track if there is one, else the first
        calls.chat.push("supervisor");
        const lines = String(body.messages[1].content).split("\n").filter((l) => l.startsWith("- id="));
        const line = lines.find((l) => /horror/.test(l)) ?? lines[0] ?? "";
        const id = /id=(\S+)/.exec(line)?.[1] ?? "none";
        return json({ choices: [{ message: { content: JSON.stringify({ id, reason: "fits the horror tone" }) } }] });
      }
      const role = sys.includes("music director") ? "music" : sys.includes("story analyst") ? "analyst" : sys.includes("art director") ? "art" : "storyboard";
      calls.chat.push(role);
      const acts = Number(/NUMBER OF ACTS: (\d+)/.exec(String(body.messages[1].content))?.[1] ?? 0);
      const ids = [...String(body.messages[1].content).matchAll(/^(S\d+): "/gm)].map((m) => m[1]!);
      // The fixture keeps the same visual beats, but returns only source IDs.
      let cursor = 0;
      const directed = { shots: BOARD.shots.map(({ narration, ...s }, i) => {
        if (!narration) return { ...s, sentenceIds: [] };
        const remaining = BOARD.shots.filter((x, k) => k >= i && x.narration).length;
        const count = Math.max(0, Math.ceil((ids.length - cursor) / remaining));
        const sentenceIds = ids.slice(cursor, cursor + count);
        cursor += count;
        return { ...s, sentenceIds };
      }) };
      const content = role === "analyst" ? BIBLE : role === "art" ? STYLE : role === "music" ? (acts ? { acts: Array.from({ length: acts }, (_, i) => ({ ...SCORE, mood: `act ${i + 1}` })) } : SCORE) : ids.length ? directed : BOARD;
      // first answer wrapped in a markdown fence to exercise extractJson
      return json({ choices: [{ message: { content: "```json\n" + JSON.stringify(content) + "\n```" } }] });
    }
    if (u.endsWith("/v1/openai/images/generations")) {
      if (opts.imageDelayMs) await new Promise((r) => setTimeout(r, opts.imageDelayMs));
      if (opts.imageStatus) return json({ detail: "nope" }, opts.imageStatus);
      calls.gen++;
      const gb = JSON.parse(String(init!.body));
      calls.prompts.push({ kind: "gen", prompt: gb.prompt });
      calls.genModels.push(`${gb.model}@${gb.size}`);
      return json({ data: [{ b64_json: (calls.gen % 2 ? imgA : imgB).toString("base64") }] });
    }
    if (u.endsWith("/v1/images/edits")) {
      calls.edit++;
      if (!(init!.body instanceof FormData)) throw new Error("edit must be multipart");
      calls.prompts.push({ kind: "edit", prompt: String(init!.body.get("prompt")) });
      calls.editModels.push(`${init!.body.get("model")}@${init!.body.get("size")}`);
      if (opts.rejectEditModel && init!.body.get("model") === opts.rejectEditModel) return json({ detail: "edits not supported" }, 422);
      if (opts.failEditOnce && !editFailed) {
        editFailed = true;
        return json({ detail: "model does not support edits" }, 422);
      }
      return json({ data: [{ b64_json: imgB.toString("base64") }] });
    }
    if (u.endsWith("/v1/openai/audio/speech")) {
      calls.speech++;
      const body = JSON.parse(String(init!.body));
      const words = String(body.input).split(/\s+/).length;
      return new Response(new Uint8Array(wav(Math.max(0.5, words * 0.12))), { headers: { "content-type": "audio/wav" } });
    }
    if (u.endsWith("/v1/inference/ACE-Step/acestep-v15-xl-sft")) {
      const body = JSON.parse(String(init!.body));
      calls.musicBodies.push(body);
      if (opts.musicRejectsFullBody && "duration" in body) return json({ detail: [{ msg: "extra field" }] }, 422);
      calls.music++;
      return json({ audio: "data:audio/wav;base64," + wav(4).toString("base64"), output_format: "wav" });
    }
    return json({ detail: `unexpected ${u}` }, 404);
  }) as typeof fetch;

  return { fetchImpl, calls };
}
