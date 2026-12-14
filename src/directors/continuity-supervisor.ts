import { promises as fs } from "node:fs";
import { z } from "zod";
import { StoppedError } from "../providers/deepinfra.js";
import { thumbnailJpeg } from "../engine/ffmpeg.js";
import { colorClause, ONE_IMAGE_FIX } from "../prompts.js";
import { getArtStyle } from "../styles.js";
import type { PanelMode } from "../prompts.js";
import type { Shot } from "../types.js";
import { drawPanelWith, repairPanel, shotCast, styleAnchor, type PanelContext } from "./panel-artist.js";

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
const HARD: IssueCode[] = [...ISSUE_CODES];
export const PANEL_QA_VERSION = 2;
export const CRITERIA_MIN = { identity: 9, content: 9, style: 9, anatomy: 8, composition: 8, storytelling: 8 } as const;
const rating = z.coerce.number().min(0).max(10);
const CriteriaSchema = z.object({ identity: rating, content: rating, style: rating, anatomy: rating, composition: rating, storytelling: rating });
export type Criteria = z.infer<typeof CriteriaSchema>;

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
The hook must score at least 8 overall and meet every independent criterion.`;

export const ReviewSchema = z.object({
  score: z.coerce.number().min(0).max(10),
  issues: z.array(z.string()).default([]),
  notes: z.string().default(""),
  fix: z.string().default(""),
});
export const PanelReviewSchema = ReviewSchema.extend({ issues: z.array(z.string()), criteria: CriteriaSchema, redraw: z.string().default("") });
export type Review = z.infer<typeof ReviewSchema> & { pass: boolean; hard: IssueCode[]; criteria?: Criteria; redraw?: string };
export function evaluatePanel(raw: z.infer<typeof PanelReviewSchema>, threshold = 8): Review {
  const issues = [...new Set(raw.issues.map((i) => i.trim().toLowerCase().replace(/[\s-]+/g, "_")).filter(Boolean))];
  const hard = issues.filter((i): i is IssueCode => (HARD as string[]).includes(i));
  const dimensionsPass = (Object.keys(CRITERIA_MIN) as (keyof Criteria)[]).every((key) => raw.criteria[key] >= CRITERIA_MIN[key]);
  return { ...raw, issues, hard, pass: raw.score >= Math.max(8, threshold) && issues.length === 0 && dimensionsPass };
}
export type RepairStrategy = "initial" | "recheck" | "redraw" | "repair" | "reframe" | "escalate";

export interface Attempt {
  attempt: number;
  mode: PanelMode;
  strategy?: RepairStrategy;
  file: string;
  fix?: string;
  review: Review | null;
  error?: string;
}

export interface QAReport {
  version?: number;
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

Judge all dimensions independently. A beautiful but wrong scene fails. Any real listed defect is a rejection,
including malformed hands, wrong content and unwanted text. Do not list harmless stylistic preferences.
Scores 9-10 mean faithful or excellent, 8 means good without visible defects, 7 or less means deficient.
criteria: identity (all required visible characters match; 10 if none required and none invented),
content (required narrative facts, objects and actions), style, anatomy (10 if no anatomy is visible),
composition (one clear shot), storytelling (the intended beat is visually clear).
Alternative framing is fine when it preserves required narrative facts, identities and action;
do not require gratuitous hands or a difficult camera angle just because the original describes them.
issues: list of codes from: ${ISSUE_CODES.join(", ")}; empty only when no real defect is visible.
fix: concrete editing instructions that target defects and preserve everything correct.
redraw: when there is a defect, write a NEW concise standalone visual description of an easier-to-draw
single image that conveys the SAME narrative beat and required objects, action and characters.
No contradictory camera directions, no invented plot events, no multi-panel layout. If hands or reflections
are not essential, use a crop or simpler silhouette; if essential, preserve them with simpler staging.
Do not invent new text or remove essential content. Describe what to draw, not what the failed image looks like.

JSON shape: {"score":number,"criteria":{"identity":number,"content":number,"style":number,"anatomy":number,"composition":number,"storytelling":number},"issues":string[],"notes":string,"fix":string,"redraw":string}`;

export async function reviewPanel(ctx: PanelContext, shot: Shot, file: string): Promise<Review> {
  const { di, project, style, cast, world, cfg } = ctx;
  const { chars, loc } = shotCast(shot, cast, world);
  const refs: { label: string; file: string }[] = chars.slice(0, 3).map((c) => ({ label: `REFERENCE — character "${c.name}" (approved design and art style):`, file: c.master }));
  const anchor = styleAnchor(cast, world, chars[0]);
  if (!refs.length && anchor) refs.push({ label: "REFERENCE — approved art style of this film (content is irrelevant, judge only the style):", file: anchor });
  if (loc && refs.length < 4) refs.push({ label: `REFERENCE — location "${loc.name}":`, file: loc.reference });

  const hook = isHookShot(shot);
  const parts: Parameters<typeof di.visionJSON>[1] = [
    `SHOT ${shot.id} (${shot.shotType}). Description: ${shot.visual}. Narration (context, not text to draw): ${shot.narration}. Intended action: ${shot.acting || "-"}.`,
    ...(hook ? [`The question this opening image must raise: ${shot.question || "-"}. Opening narration is added later, NOT in the image.`] : []),
    `Film style: ${style.name}; ${colorClause(style)}; ${style.lineWork}; ${style.shading}. REQUIRED ART STYLE: ${getArtStyle(style.artStyle).qaRule}`,
    `Characters that should appear: ${chars.map((c) => c.prompt).join(" | ") || "none named"}`,
  ];
  for (const r of refs) parts.push({ label: r.label, image: await thumbnailJpeg(project.p(r.file), 512) });
  parts.push({ label: "CANDIDATE panel to judge:", image: await thumbnailJpeg(file, 1024) });
  if (hook) parts.push({ label: "The SAME candidate at phone-thumbnail size (does it still read?):", image: await thumbnailJpeg(file, 180) });

  const raw = await di.visionJSON(hook ? SYSTEM + HOOK_RULES : SYSTEM, parts, PanelReviewSchema, { model: cfg.qaModel, label: `art check ${shot.id}` });
  return evaluatePanel(raw, cfg.qaThreshold);
}

/** Shot 1 / the hook: the thumbnail and the first second, checked harder and redrawn more. */
export function isHookShot(shot: Shot) {
  return shot.loop === "hook" || shot.id === "shot_001";
}

/** Repeated defects trigger a different panel strategy (reference QA still uses its own policy). */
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

/** Select an alternative, not an endless repetition of the same prompt. */
export function planRepair(attempts: Attempt[], hasChars: boolean, lastAttempt: boolean, canEscalate: boolean): { strategy: RepairStrategy; mode: PanelMode; source?: Attempt; fix: string; visual?: string } {
  const reviewed = attempts.filter((a) => a.review);
  const last = reviewed.at(-1);
  const r = last?.review;
  const mode = nextMode(last?.mode ?? "text", r?.issues ?? [], hasChars);
  const repeated = stuckOn(attempts.map((a) => a.review));
  const repairable = reviewed.filter((a) => a.review!.score >= 7 && a.review!.issues.length > 0 &&
    a.review!.issues.every((i) => ["anatomy", "text_artifacts"].includes(i)) &&
    (a.review!.criteria?.identity ?? 0) >= 9 && (a.review!.criteria?.content ?? 0) >= 9 &&
    (a.review!.criteria?.style ?? 0) >= 9);
  const source = repairable.sort((a, b) => score(b) - score(a))[0];
  const baseFix = [r?.fix, r?.issues.includes("multi_panel") ? ONE_IMAGE_FIX : "", "Preserve the same narrative event, required characters and approved art style."].filter(Boolean).join(" ");
  const simple = [baseFix, "Use a simple single-camera composition with one focal action; crop unnecessary hands and avoid unnecessary complex reflections. Keep all essential objects and actions."].join(" ");
  if (lastAttempt && canEscalate) return { strategy: "escalate", mode, source: source && !repeated.length ? source : undefined, fix: simple, visual: r?.redraw || undefined };
  if (repeated.length || attempts.length >= 4) return { strategy: "reframe", mode: hasChars ? (last?.mode === "single-ref" ? "sheet" : "single-ref") : (last?.mode === "style-ref" ? "text" : "style-ref"), fix: simple, visual: r?.redraw || undefined };
  if (source && !attempts.some((a) => a.strategy === "repair")) return { strategy: "repair", mode: source.mode, source, fix: [source.review?.fix, baseFix].filter(Boolean).join(" ") };
  if ((attempts.length >= 3 || lastAttempt) && r?.redraw) return { strategy: "reframe", mode, fix: simple, visual: r.redraw };
  return { strategy: "redraw", mode, fix: baseFix };
}

/** Only verified candidates become final panels; existing panels may be rechecked without regenerating them. */
export async function drawSupervisedPanel(ctx: PanelContext, shot: Shot, opts: { recheck?: boolean } = {}): Promise<QAReport> {
  const { project, cfg, log } = ctx;
  const { chars } = shotCast(shot, ctx.cast, ctx.world);
  const attempts: Attempt[] = [];
  const final = "shots/" + shot.id + ".png";
  const reportPath = "shots/.qa/" + shot.id + ".json";
  const retryLimit = () => Math.max(0, Math.min(30, Math.floor(Number.isFinite(cfg.qaRetries) ? cfg.qaRetries : 0))) + (isHookShot(shot) ? HOOK_EXTRA_RETRIES : 0);
  const rechecking = Boolean(opts.recheck && project.has(final));
  let budget = 1 + retryLimit() + Number(rechecking);
  for (let n = 0; n < budget; n++) {
    budget = Math.min(budget, 1 + retryLimit() + Number(rechecking));
    if (n >= budget) break;
    const out = "shots/.qa/" + shot.id + "-a" + (n + 1) + ".png";
    const fallback = Boolean(cfg.editFallbackModel && (cfg.imageProvider === "local" || cfg.editFallbackModel !== cfg.editModel));
    const plan = n === 0 ? undefined : planRepair(attempts, chars.length > 0, n === budget - 1, fallback);
    const strategy: RepairStrategy = n === 0 ? (rechecking ? "recheck" : "initial") : plan!.strategy;
    const a: Attempt = { attempt: n + 1, mode: plan?.mode ?? (chars.length ? "sheet" : "text"), strategy, file: out, fix: plan?.fix, review: null };
    await project.remove(out);
    try {
      if (strategy === "recheck") await project.write(out, await fs.readFile(project.p(final)));
      else if (plan?.source) {
        const repaired = await repairPanel(ctx, shot, plan.source.file, { out, fix: plan.fix, escalate: strategy === "escalate" });
        a.mode = repaired.mode;
      } else {
        const reframe = strategy === "reframe" || strategy === "escalate";
        const simpler = reframe ? { ...shot, visual: plan?.visual || shot.visual, angle: "", acting: "" } : shot;
        const drawn = await drawPanelWith(ctx, simpler, { mode: plan?.mode, fix: plan?.fix, out, reframe, escalate: strategy === "escalate" });
        a.mode = drawn.mode;
      }
    } catch (e) {
      if (e instanceof StoppedError) throw e;
      a.error = "Generation: " + (e as Error).message.slice(0, 180);
      attempts.push(a);
      log("  ⚠ " + shot.id + ": " + a.error);
      continue;
    }
    for (let check = 0; check < 2; check++) {
      try {
        a.review = await reviewPanel(ctx, shot, project.p(out));
        a.error = undefined;
        break;
      } catch (e) {
        if (e instanceof StoppedError) throw e;
        a.error = (e as Error).message.slice(0, 200);
        log("  ⚠ " + shot.id + ": QA check unavailable (" + a.error + "), " + (check === 0 ? "retrying review" : "unverified"));
      }
    }
    attempts.push(a);
    const r = a.review;
    if (r?.pass) {
      log("  ✓ " + shot.id + ": " + (n > 0 ? "fixed on attempt " + (n + 1) + " (score " + r.score + ")" : "art check passed (" + r.score + "/10)"));
      break;
    }
    if (!r) break;
    if (n + 1 < budget) log("  ↻ " + shot.id + ": " + (r.issues.join(", ") || "low criterion score") + " (score " + r.score + ") → escalating repair");
    if (r.notes) log("     reviewer: " + r.notes.slice(0, 140));
  }

  const passed = attempts.find((a) => a.review?.pass);
  const best = passed ?? attempts.reduce((b, a) => score(a) > score(b) ? a : b, attempts[0]!);
  const report: QAReport = { version: PANEL_QA_VERSION, shotId: shot.id, passed: Boolean(passed), chosen: best.attempt, score: best.review?.score ?? null, attempts };
  if (passed) await fs.copyFile(project.p(passed.file), project.p(final));
  else {
    await project.remove(final);
    log("  ⚠ " + shot.id + ": QA exhausted after " + attempts.length + " attempt(s); no panel accepted");
  }
  await project.writeJson(reportPath, report);
  return report;
}
const score = (a: Attempt) => a.review ? a.review.score - a.review.issues.length * 2 : -1;
