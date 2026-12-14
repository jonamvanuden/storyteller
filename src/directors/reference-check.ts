import { promises as fs } from "node:fs";
import path from "node:path";
import { thumbnailJpeg } from "../engine/ffmpeg.js";
import type { StorytellerConfig } from "../config.js";
import type { DeepInfra } from "../providers/deepinfra.js";
import type { Project } from "../project.js";
import { filmStyleContract, ONE_IMAGE_FIX } from "../prompts.js";
import type { Style } from "../types.js";
import { ISSUE_CODES, ReviewSchema, SAME_PROBLEM_LIMIT, stuckOn, type IssueCode, type Review } from "./continuity-supervisor.js";

/**
 * Cast portraits and location backgrounds are the references every later panel is drawn from, so a
 * reference that comes out as a comic page, with speech bubbles or with people in an empty room poisons
 * the whole film. Each one is checked and redrawn like a panel.
 */
export type ReferenceKind = "portrait" | "location";

/** Anything here fails a reference, whatever the score: it would be copied into every panel. */
const HARD: IssueCode[] = ["multi_panel", "text_artifacts", "style_mismatch", "photorealistic", "duplicate_character", "wrong_character", "wrong_content"];

const SYSTEM = `You check a REFERENCE image for an illustrated film. Every later panel is drawn FROM this image, so any
flaw is copied into the whole film. Judge it strictly.

1. LAYOUT: it must be ONE single image filling the frame. A comic page, several panels, inset panels, borders,
   gutters, a grid, a split screen or a character sheet with several views is "multi_panel".
2. TEXT: speech bubbles, captions, letters, sound effects, watermarks or signatures → "text_artifacts".
3. ART STYLE: follow the supplied FILM VISUAL SPECIFICATION, not a universal ink/manga default. A genuine departure → "style_mismatch".
   Use "photorealistic" only when a photographic or 3D rendering contradicts the film specification.
4. CONTENT:
   - PORTRAIT: exactly ONE person, the described character, upper body on a plain background. More than one person,
     or the same person twice → "duplicate_character"; wrong age, gender, hair or outfit → "wrong_character".
   - LOCATION: the described place, EMPTY. Any person or face in it → "wrong_content"; another place → "wrong_content".
5. Unintentionally malformed hands or limbs for the selected style → "anatomy". Intentional simplified anatomy is valid.

score: 0-10 (10 = perfect reference, 7 = acceptable). issues: codes from: ${ISSUE_CODES.join(", ")}.
fix: one or two concrete sentences to ADD to the image prompt that would correct the problems, phrased as what to
draw (e.g. "One single full-frame picture of the empty bedroom, nobody in the room.").

JSON shape: {"score":number,"issues":string[],"notes":string,"fix":string}`;

export interface ReferenceAttempt {
  attempt: number;
  file: string;
  fix?: string;
  review: Review | null;
  error?: string;
}

export interface ReferenceReport {
  kind: ReferenceKind;
  id: string;
  name: string;
  passed: boolean;
  chosen: number;
  score: number | null;
  attempts: ReferenceAttempt[];
}

export async function reviewReference(
  di: DeepInfra,
  cfg: StorytellerConfig,
  style: Style,
  ref: { kind: ReferenceKind; id: string; name: string; description: string },
  file: string,
): Promise<Review> {
  const parts: Parameters<typeof di.visionJSON>[1] = [
    `REFERENCE CHECK ${ref.kind} ${ref.id}: ${ref.kind === "portrait" ? "character portrait of" : "empty location"} "${ref.name}". ${ref.description}`,
    filmStyleContract(style),
    { label: "CANDIDATE reference image to judge:", image: await thumbnailJpeg(file, 768) },
  ];
  const raw = await di.visionJSON(SYSTEM, parts, ReviewSchema, { model: cfg.qaModel, label: `art check ${ref.kind} ${ref.name}` });
  const issues = raw.issues.map((i) => i.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  const hard = issues.filter((i): i is IssueCode => (HARD as string[]).includes(i));
  return { ...raw, issues, hard, pass: raw.score >= cfg.qaThreshold && hard.length === 0 };
}

/**
 * Draw → check → (add the reviewer's fix, redraw) until it passes or the art check's redraws run out.
 * The best attempt is written to `rel`; attempts and the report go to `<dir of rel>/.qa/`.
 */
export async function drawCheckedReference(
  opts: {
    di: DeepInfra;
    project: Project;
    cfg: StorytellerConfig;
    style: Style;
    log: (m: string) => void;
    rel: string;
    ref: { kind: ReferenceKind; id: string; name: string; description: string };
  },
  draw: (fix: string | undefined) => Promise<Buffer>,
): Promise<ReferenceReport> {
  const { di, project, cfg, style, log, rel, ref } = opts;
  const qaDir = path.posix.join(path.posix.dirname(rel), ".qa");
  const stem = ref.kind === "portrait" ? "master" : ref.id;
  await fs.mkdir(project.p(qaDir), { recursive: true });
  const attempts: ReferenceAttempt[] = [];
  let fix: string | undefined;
  const what = `${ref.kind === "portrait" ? "portrait" : "background"} ${ref.name}`;

  for (let n = 0; n <= cfg.qaRetries; n++) {
    const out = `${qaDir}/${stem}-a${n + 1}.png`;
    log(`[QA ${what} attempt ${n + 1}] candidate=${out}\nRepair instructions: ${fix || "(initial)"}`);
    await project.write(out, await draw(fix));
    const a: ReferenceAttempt = { attempt: n + 1, file: out, fix, review: null };
    attempts.push(a);
    try {
      a.review = await reviewReference(di, cfg, style, ref, project.p(out));
    } catch (e) {
      a.error = (e as Error).message.slice(0, 200);
      log(`  ⚠ ${what}: art check unavailable (${a.error}); keeping it`);
      break;
    }
    const r = a.review;
    log(`[QA ${what} attempt ${n + 1}] ${r.pass ? "ACCEPTED" : "REJECTED"} · overall=${r.score}/10 (min ${cfg.qaThreshold})\nIssues: ${r.issues.join(", ") || "none"}\nHard failures: ${r.hard.join(", ") || "none"}\nReviewer: ${r.notes}\nSuggested correction: ${r.fix}`);
    if (r.pass) {
      if (n > 0) log(`  ✓ ${what}: fixed on attempt ${n + 1} (score ${r.score})`);
      break;
    }
    if (n === cfg.qaRetries) {
      log(`  ⚠ ${what}: still off after ${n + 1} attempts (${r.issues.join(", ") || `score ${r.score}`}); keeping the best one`);
      break;
    }
    const stuck = stuckOn(attempts.map((x) => x.review));
    if (stuck.length) {
      log(`  ⚠ ${what}: ${stuck.join(", ")} ${SAME_PROBLEM_LIMIT} times in a row, more redraws won't change it; keeping the best of ${n + 1}`);
      break;
    }
    fix = [r.fix, r.issues.includes("multi_panel") ? ONE_IMAGE_FIX : ""].filter(Boolean).join(" ");
    log(`  ↻ ${what}: ${r.issues.join(", ") || "low score"} (score ${r.score}) → redrawing`);

  }

  const score = (a: ReferenceAttempt) => (a.review ? a.review.score - (a.review.hard.length ? 5 : 0) : -1);
  const best = attempts.reduce((b, a) => (score(a) > score(b) ? a : b), attempts[0]!);
  await fs.copyFile(project.p(best.file), project.p(rel));
  const report: ReferenceReport = {
    kind: ref.kind,
    id: ref.id,
    name: ref.name,
    passed: Boolean(best.review?.pass) || (attempts.length === 1 && !!best.error),
    chosen: best.attempt,
    score: best.review?.score ?? null,
    attempts,
  };
  log(`[QA ${what}] Selected attempt ${best.attempt}/${attempts.length} · ${best.review?.pass ? "passed" : best.review ? "below standard (existing reference fallback policy)" : "unverified (existing reference fallback policy)"}`);
  await project.writeJson(`${qaDir}/${stem}.json`, report);
  return report;
}
