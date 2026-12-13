import { promises as fs } from "node:fs";
import { z } from "zod";
import { thumbnailJpeg } from "../engine/ffmpeg.js";
import { colorClause, ONE_IMAGE_FIX } from "../prompts.js";
import { getArtStyle } from "../styles.js";
import type { PanelMode } from "../prompts.js";
import type { Shot } from "../types.js";
import { drawPanelWith, shotCast, styleAnchor, type PanelContext } from "./panel-artist.js";

export const ISSUE_CODES = [
  "style_mismatch",
  "photorealistic",
  "multi_panel",
  "duplicate_character",
  "wrong_character",
  "text_artifacts",
  "wrong_content",
  "anatomy",
  "weak_hook",
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];

/** Problems that always fail a panel, whatever the score. */
const HARD: IssueCode[] = ["style_mismatch", "photorealistic", "multi_panel", "duplicate_character", "wrong_character", "weak_hook"];

/** The first shot is the thumbnail and decides whether anyone stays: it gets this many extra redraws. */
export const HOOK_EXTRA_RETRIES = 3;

/** Extra checks for shot 1, the hook. */
const HOOK_RULES = `
THIS IS SHOT 1, THE HOOK: the thumbnail and the first second of the film, the most important image. ALSO check, strictly:
6. PREMISE: a stranger seeing only this image understands what the story is about (its central object or situation is
   clear and unmistakable). A generic scared face or a vague scene → "weak_hook".
7. QUESTION: the image itself poses one clear, burning question (something wrong, hidden or impossible) → else "weak_hook".
8. THUMBNAIL: one bold focal point that still reads at phone-thumbnail size; not cluttered → else "weak_hook".
9. The top fifth should be calm and dark enough for a title over it; busy detail there is a minor issue (lower the score).
For the hook, score 7 means "a viewer would stop scrolling"; below that it fails.`;

export const ReviewSchema = z.object({
  score: z.coerce.number().min(0).max(10),
  issues: z.array(z.string()).default([]),
  notes: z.string().default(""),
  fix: z.string().default(""),
});
export type Review = z.infer<typeof ReviewSchema> & { pass: boolean; hard: IssueCode[] };

export interface Attempt {
  attempt: number;
  mode: PanelMode;
  file: string;
  fix?: string;
  review: Review | null;
  error?: string;
}

export interface QAReport {
  shotId: string;
  passed: boolean;
  chosen: number;
  score: number | null;
  attempts: Attempt[];
}

const SYSTEM = `You are the continuity supervisor of an illustrated film. You compare a CANDIDATE panel with the film's
REFERENCE images (approved art style and character designs) and decide if it can go into the film.

Check, strictly:
1. ART STYLE: same line work, inking, screentones/shading and colour treatment as the references. A different
   rendering style (painterly, photographic, 3D, different colouring, much more detailed or realistic faces) is "style_mismatch"
   ("photorealistic" if it looks like a photo or 3D render).
2. LAYOUT: it must be ONE single full-bleed image. A comic page with several panels, inset panels, borders,
   gutters or a split screen is "multi_panel".
3. CHARACTERS: each named character must match their reference (face, hair, outfit, age) → else "wrong_character";
   the same character drawn twice → "duplicate_character".
4. Speech bubbles, captions, watermarks or signatures → "text_artifacts" (in-world signs are fine).
5. It should show what the shot description asks → else "wrong_content". Broken hands/limbs → "anatomy".

score: 0-10 overall usability (10 = perfect match, 7 = acceptable).
issues: list of codes from: ${ISSUE_CODES.join(", ")}.
fix: one or two concrete sentences to ADD to the image prompt that would correct the problems
(e.g. "Draw in flat black ink with grey screentone shading like the references, no painterly rendering.").

JSON shape: {"score":number,"issues":string[],"notes":string,"fix":string}`;

export async function reviewPanel(ctx: PanelContext, shot: Shot, file: string): Promise<Review> {
  const { di, project, style, cast, world, cfg } = ctx;
  const { chars, loc } = shotCast(shot, cast, world);
  const refs: { label: string; file: string }[] = chars.slice(0, 3).map((c) => ({ label: `REFERENCE — character "${c.name}" (approved design and art style):`, file: c.master }));
  const anchor = styleAnchor(cast, world, chars[0]);
  // a style preset: the film's look is fixed by its reference images, so judge the style against two of them
  for (const r of (ctx.styleRefs ?? []).slice(0, 2)) refs.unshift({ label: "REFERENCE — this film's FIXED ART STYLE (judge only the style against it; its content is irrelevant):", file: r });
  if (!refs.length && anchor) refs.push({ label: "REFERENCE — approved art style of this film (content is irrelevant, judge only the style):", file: anchor });
  if (loc && refs.length < 4) refs.push({ label: `REFERENCE — location "${loc.name}":`, file: loc.reference });

  const hook = isHookShot(shot);
  const parts: Parameters<typeof di.visionJSON>[1] = [
    `SHOT ${shot.id} (${shot.shotType}). Description: ${shot.visual}`,
    ...(hook ? [`The question this opening image must raise: ${shot.question || "-"}. On-screen hook text (added later, NOT in the image): ${shot.hookText || "-"}`] : []),
    `Film style: ${style.name}; ${colorClause(style)}; ${style.lineWork}; ${style.shading}. REQUIRED ART STYLE: ${getArtStyle(style.artStyle).qaRule}`,
    `Characters that should appear: ${chars.map((c) => c.prompt).join(" | ") || "none named"}`,
  ];
  for (const r of refs) parts.push({ label: r.label, image: await thumbnailJpeg(project.p(r.file), 512) });
  parts.push({ label: "CANDIDATE panel to judge:", image: await thumbnailJpeg(file, 768) });
  if (hook) parts.push({ label: "The SAME candidate at phone-thumbnail size (does it still read?):", image: await thumbnailJpeg(file, 180) });

  const raw = await di.visionJSON(hook ? SYSTEM + HOOK_RULES : SYSTEM, parts, ReviewSchema, { model: cfg.qaModel, label: `art check ${shot.id}` });
  const issues = raw.issues.map((i) => i.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  const hard = issues.filter((i): i is IssueCode => (HARD as string[]).includes(i));
  return { ...raw, issues, hard, pass: raw.score >= cfg.qaThreshold && hard.length === 0 };
}

/** Shot 1 / the hook: the thumbnail and the first second, checked harder and redrawn more. */
export function isHookShot(shot: Shot) {
  return shot.loop === "hook" || shot.id === "shot_001";
}

/** After the same problem this many times in a row, more redraws will not fix it (the prompt itself causes it). */
export const SAME_PROBLEM_LIMIT = 3;

/**
 * The problems found in each of the last SAME_PROBLEM_LIMIT failed reviews (empty = keep trying).
 * E.g. blood on a portrait three times running: the style prompt asks for it, a 4th draw won't differ.
 */
export function stuckOn(reviews: (Review | null)[]): string[] {
  const last = reviews.slice(-SAME_PROBLEM_LIMIT);
  if (last.length < SAME_PROBLEM_LIMIT || last.some((r) => !r || r.pass || !r.issues.length)) return [];
  return last.slice(1).reduce((common, r) => common.filter((i) => r!.issues.includes(i)), [...last[0]!.issues]);
}

/** Pick the next drawing strategy from what went wrong. */
export function nextMode(prev: PanelMode, issues: string[], hasChars: boolean): PanelMode {
  if (issues.includes("multi_panel") || issues.includes("duplicate_character")) return hasChars ? "single-ref" : "text";
  if (issues.includes("style_mismatch") || issues.includes("photorealistic")) return "style-ref";
  if (issues.includes("wrong_character")) return hasChars ? "single-ref" : prev;
  return prev;
}

/**
 * Draw → review → (rewrite prompt, change strategy, redraw) until it passes or retries run out.
 * The best-scoring attempt becomes shots/<id>.png; the report goes to shots/.qa/<id>.json.
 */
export async function drawSupervisedPanel(ctx: PanelContext, shot: Shot): Promise<QAReport> {
  const { project, cfg, log } = ctx;
  const { chars } = shotCast(shot, ctx.cast, ctx.world);
  const attempts: Attempt[] = [];
  let mode: PanelMode | undefined;
  let fix: string | undefined;

  const retries = isHookShot(shot) ? cfg.qaRetries + HOOK_EXTRA_RETRIES : cfg.qaRetries;
  for (let n = 0; n <= retries; n++) {
    const out = `shots/.qa/${shot.id}-a${n + 1}.png`;
    const drawn = await drawPanelWith(ctx, shot, { mode, fix, out });
    const a: Attempt = { attempt: n + 1, mode: drawn.mode, file: out, fix, review: null };
    try {
      a.review = await reviewPanel(ctx, shot, project.p(out));
    } catch (e) {
      a.error = (e as Error).message.slice(0, 200);
      log(`  ⚠ ${shot.id}: QA check unavailable (${a.error}); keeping panel`);
      attempts.push(a);
      break;
    }
    attempts.push(a);
    const r = a.review;
    if (r.pass) {
      if (n > 0) log(`  ✓ ${shot.id}: fixed on attempt ${n + 1} (score ${r.score})`);
      else log(`  ✓ ${shot.id}: art check passed (${r.score}/10)${r.issues.length ? ` · minor: ${r.issues.join(", ")}` : ""}`);
      break;
    }
    if (n === retries) {
      log(`  ⚠ ${shot.id}: still off after ${n + 1} attempts (${r.issues.join(", ") || `score ${r.score}`}); keeping the best one`);
      break;
    }
    const stuck = stuckOn(attempts.map((x) => x.review));
    if (stuck.length) {
      log(`  ⚠ ${shot.id}: ${stuck.join(", ")} ${SAME_PROBLEM_LIMIT} times in a row, more redraws won't change it; keeping the best of ${n + 1}`);
      break;
    }
    mode = nextMode(drawn.mode, r.issues, chars.length > 0);
    fix = [r.fix, r.issues.includes("multi_panel") ? ONE_IMAGE_FIX : ""].filter(Boolean).join(" ");
    log(`  ↻ ${shot.id}: ${r.issues.join(", ") || "low score"} (score ${r.score}) → redrawing (${mode})`);
    if (r.notes) log(`     reviewer: ${r.notes.slice(0, 140)}`);
    if (fix) log(`     fix added to prompt: ${fix.slice(0, 140)}`);
  }

  const best = attempts.reduce((b, a) => (score(a) > score(b) ? a : b), attempts[0]!);
  await fs.copyFile(project.p(best.file), project.p(`shots/${shot.id}.png`));
  const report: QAReport = {
    shotId: shot.id,
    passed: Boolean(best.review?.pass) || (attempts.length === 1 && !!best.error),
    chosen: best.attempt,
    score: best.review?.score ?? null,
    attempts,
  };
  await project.writeJson(`shots/.qa/${shot.id}.json`, report);
  return report;
}

/**
 * The opening image, batch mode: draw `count` candidates, judge each one with the hook rules, keep the best.
 * If none of them passes, fall back to the normal redraw loop (with the hook's extra tries).
 */
export async function drawBestOpener(ctx: PanelContext, shot: Shot, count = 3): Promise<QAReport> {
  const { project, log } = ctx;
  const attempts: Attempt[] = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const out = `shots/.qa/${shot.id}-opener${i + 1}.png`;
      const drawn = await drawPanelWith(ctx, shot, { out });
      const a: Attempt = { attempt: i + 1, mode: drawn.mode, file: out, review: null };
      try {
        a.review = await reviewPanel(ctx, shot, project.p(out));
      } catch (e) {
        a.error = (e as Error).message.slice(0, 200);
      }
      return a;
    }),
  );
  const scores = attempts.map((a) => (a.review ? `${a.review.score}${a.review.pass ? "✓" : "✗"}` : "?")).join(" · ");
  const best = attempts.reduce((b, a) => (score(a) > score(b) ? a : b), attempts[0]!);
  if (!best.review?.pass && attempts.some((a) => a.review)) {
    log(`  🪝 ${shot.id}: ${count} openers drawn (${scores}), none strong enough → redrawing with the hook rules`);
    return drawSupervisedPanel(ctx, shot);
  }
  log(`  🪝 ${shot.id}: ${count} openers drawn (${scores}) → kept #${best.attempt}`);
  await fs.copyFile(project.p(best.file), project.p(`shots/${shot.id}.png`));
  const report: QAReport = { shotId: shot.id, passed: Boolean(best.review?.pass) || !best.review, chosen: best.attempt, score: best.review?.score ?? null, attempts };
  await project.writeJson(`shots/.qa/${shot.id}.json`, report);
  return report;
}

const score = (a: Attempt) => (a.review ? a.review.score - (a.review.hard.length ? 5 : 0) : -1);
