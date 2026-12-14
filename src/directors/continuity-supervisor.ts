import { promises as fs } from "node:fs";
import { z } from "zod";
import { StoppedError } from "../providers/deepinfra.js";
import { thumbnailJpeg } from "../engine/ffmpeg.js";
import { firstSentence } from "../remotion/opener.js";
import { filmStyleContract, ONE_IMAGE_FIX } from "../prompts.js";
import type { PanelMode } from "../prompts.js";
import type { Shot } from "../types.js";
import { drawPanelWith, repairPanel, shotCast, styleAnchor, type PanelContext } from "./panel-artist.js";
import { applyHookConcept, hookIssues, hookMerit, HOOK_MIN, HookAssessmentSchema, HOOK_CONCEPT_COUNT, HOOK_POLISH_COUNT, planHookConcepts, rankHookImages, type HookAssessment, type HookConcept } from "./hook-director.js";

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
  "generic_premise",
  "missing_impossible_visual",
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];

/** Problems that always fail a panel, whatever the score. */
const HARD: IssueCode[] = [...ISSUE_CODES];
export const PANEL_QA_VERSION = 2;
export const HOOK_QA_VERSION = 3;
export function requiredPanelVersion(shot: Shot) { return isHookShot(shot) ? HOOK_QA_VERSION : PANEL_QA_VERSION; }
export const CRITERIA_MIN = { identity: 9, content: 9, style: 9, anatomy: 8, composition: 8, storytelling: 8 } as const;
const rating = z.coerce.number().min(0).max(10);
const CriteriaSchema = z.object({ identity: rating, content: rating, style: rating, anatomy: rating, composition: rating, storytelling: rating });
export type Criteria = z.infer<typeof CriteriaSchema>;

/** The first shot is the thumbnail and decides whether anyone stays: it gets this many extra redraws. */
export const HOOK_EXTRA_RETRIES = 3;

/** Extra checks for shot 1, the hook. */
const HOOK_RULES = `
THIS IS SHOT 1, THE HOOK. Judge the actual image first, including its phone-size version.
6. PREMISE: Without reading the narration overlay, could a stranger recognize the specific claim/conflict?
   A laptop, empty room, timestamp, generic shadow or frightened face alone is generic_premise. If the picture
   could illustrate five unrelated stories, reject it. For AI communicating with dead people, both the AI and a
   visible deceased presence or unmistakable concrete evidence of the contact must be present.
7. EVIDENCE: Name the specific evidence visible in the pixels, not in the prompt. missing_impossible_visual
   means the distinctive extraordinary claim or conflict is not visually supported. For non-supernatural stories,
   require concrete evidence of the real stakes or contradiction, not invented paranormal events.
8. IMPACT: Is the focal image emotionally arresting, novel, and curiosity-inducing, rather than pretty but dull?
9. THUMBNAIL: one strong focal point that reads instantly at phone size, with a quiet top area for the first narration sentence.
Never infer invisible evidence from the description. Score each hook dimension independently. A technical 10/10
does not compensate for an uninteresting hook. Add any generic_premise, missing_impossible_visual or weak_hook issues.
In addition to the normal panel review JSON, return:
"hookCriteria":{"premise":number,"evidence":number,"distinctiveness":number,"emotionalImpact":number,"curiosity":number,"thumbnail":number},
"visibleEvidence":string,"genericPremise":boolean,"missingPremiseEvidence":boolean.
`;

export const ReviewSchema = z.object({
  score: z.coerce.number().min(0).max(10),
  issues: z.array(z.string()).default([]),
  notes: z.string().default(""),
  fix: z.string().default(""),
});
export const PanelReviewSchema = ReviewSchema.extend({ issues: z.array(z.string()), criteria: CriteriaSchema, redraw: z.string().default("") });
export const HookReviewSchema = PanelReviewSchema.merge(HookAssessmentSchema);
export type Review = z.infer<typeof ReviewSchema> & { pass: boolean; hard: IssueCode[]; criteria?: Criteria; redraw?: string } & Partial<HookAssessment>;
export function evaluatePanel(raw: z.infer<typeof PanelReviewSchema>, threshold = 8): Review {
  const issues = [...new Set(raw.issues.map((i) => i.trim().toLowerCase().replace(/[\s-]+/g, "_")).filter(Boolean))];
  const hard = issues.filter((i): i is IssueCode => (HARD as string[]).includes(i));
  const dimensionsPass = (Object.keys(CRITERIA_MIN) as (keyof Criteria)[]).every((key) => raw.criteria[key] >= CRITERIA_MIN[key]);
  return { ...raw, issues, hard, pass: raw.score >= Math.max(8, threshold) && issues.length === 0 && dimensionsPass };
}
export type RepairStrategy = "initial" | "recheck" | "redraw" | "repair" | "reframe" | "escalate" | "hook-concept" | "hook-polish";

export function evaluateHook(raw: z.infer<typeof HookReviewSchema>, threshold = 8): Review {
  return evaluatePanel({ ...raw, issues: [...raw.issues, ...hookIssues(raw)] }, threshold);
}

/** Log the software's decision separately from the model's raw response. */
export function panelDecision(review: Review, threshold: number): string {
  const min = Math.max(8, threshold);
  const gates = (actual: Record<string, number> | undefined, required: Record<string, number>) =>
    Object.entries(required).map(([name, value]) => `${name}=${actual?.[name] ?? "missing"}/10 (min ${value}) ${(actual?.[name] ?? -1) >= value ? "PASS" : "FAIL"}`).join("; ");
  return [
    review.pass ? "ACCEPTED / eligible" : "REJECTED",
    `overall=${review.score}/10 (min ${min}) ${review.score >= min ? "PASS" : "FAIL"}`,
    "Issues: " + (review.issues.join(", ") || "none"),
    "Technical gates: " + gates(review.criteria, CRITERIA_MIN),
    ...(review.hookCriteria ? ["Hook gates: " + gates(review.hookCriteria, HOOK_MIN), "Visible evidence: " + review.visibleEvidence, "Generic premise: " + review.genericPremise + "; missing evidence: " + review.missingPremiseEvidence] : []),
    "Reviewer: " + review.notes,
    "Suggested correction: " + review.fix,
    "Alternative visual: " + (review.redraw || "(none)"),
  ].join("\n");
}

export interface Attempt {
  attempt: number;
  mode: PanelMode;
  strategy?: RepairStrategy;
  concept?: HookConcept;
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
  ranking?: { winner: number; reason: string; method: "vision" | "scores" };
  /** Not passed, but the per-image attempt cap was reached and the best attempt was put in the film. */
  bestOf?: boolean;
  /** A snapshot written while the round is still drawing (the Studio shows the tries live). */
  inProgress?: boolean;
}

const SYSTEM = `You are the continuity supervisor of an illustrated film. You compare a CANDIDATE panel with the film's
REFERENCE images (character designs, locations and compatible visual style) and decide if it can go into the film.

Check, strictly:
1. ART STYLE: match the supplied FILM VISUAL SPECIFICATION, including its rendering technique and colour treatment.
   A genuine departure is "style_mismatch"; use "photorealistic" only if photographic or 3D rendering contradicts that specification.
   Never enforce ink, screentones, realism or any particular rendering technique unless this film calls for it.
   References that conflict with the film specification are not style authorities.
2. LAYOUT: it must be ONE single full-bleed image. A comic page with several panels, inset panels, borders,
   gutters or a split screen is "multi_panel".
3. CHARACTERS: each named character must match their reference (face, hair, outfit, age) → else "wrong_character";
   the same character drawn twice → "duplicate_character".
4. Speech bubbles, captions, watermarks or signatures → "text_artifacts" (in-world signs are fine).
5. It should show what the shot description asks → else "wrong_content". Unintentionally malformed hands/limbs for this style → "anatomy".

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

export async function reviewPanel(ctx: PanelContext, shot: Shot, file: string, concept?: HookConcept): Promise<Review> {
  const { di, project, style, cast, world, cfg } = ctx;
  const { chars, loc } = shotCast(shot, cast, world);
  const refs: { label: string; file: string }[] = chars.slice(0, 3).map((c) => ({ label: `REFERENCE — character "${c.name}" (character design; use style only if compatible with film specification):`, file: c.master }));
  const anchor = styleAnchor(cast, world, chars[0]);
  if (!refs.length && anchor) refs.push({ label: "REFERENCE — film style reference (content irrelevant; film specification takes precedence):", file: anchor });
  if (loc && refs.length < 4) refs.push({ label: `REFERENCE — location "${loc.name}":`, file: loc.reference });

  const hook = isHookShot(shot);
  const parts: Parameters<typeof di.visionJSON>[1] = [
    `SHOT ${shot.id} (${shot.shotType}). Description: ${shot.visual}. Narration (context, not text to draw): ${shot.narration}. Intended action: ${shot.acting || "-"}.`,
    ...(hook ? [`The first narration sentence (actual premise): ${firstSentence(shot.narration)}. The question this opening image must raise: ${shot.question || "-"}. Opening narration is added later, NOT in the image.`, ...(concept ? [`Concept promises visible evidence: ${concept.evidence}. Verify it is actually visible; do not assume it.`] : [])] : []),
    filmStyleContract(style),
    `Characters that should appear: ${chars.map((c) => c.prompt).join(" | ") || "none named"}`,
  ];
  for (const r of refs) parts.push({ label: r.label, image: await thumbnailJpeg(project.p(r.file), 512) });
  parts.push({ label: "CANDIDATE panel to judge:", image: await thumbnailJpeg(file, 1024) });
  if (hook) parts.push({ label: "The SAME candidate at phone-thumbnail size (does it still read?):", image: await thumbnailJpeg(file, 180) });

  if (hook) {
    const raw = await di.visionJSON(SYSTEM + HOOK_RULES, parts, HookReviewSchema, { model: cfg.qaModel, label: `art check ${shot.id}` });
    return evaluateHook(raw, cfg.qaThreshold);
  }
  const raw = await di.visionJSON(SYSTEM, parts, PanelReviewSchema, { model: cfg.qaModel, label: `art check ${shot.id}` });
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

export interface RepairRoundOptions {
  recheck?: boolean;
  /** Earlier rejected attempts, kept for diagnosis, strategy selection and Studio history. */
  previousAttempts?: Attempt[];
  /** At most this many new drawings in this round (the per-image cap minus what earlier rounds used). */
  maxNew?: number;
}

/** One bounded round; production invokes further rounds automatically until a panel passes. */
export async function drawSupervisedPanel(ctx: PanelContext, shot: Shot, opts: RepairRoundOptions = {}): Promise<QAReport> {
  if (isHookShot(shot)) return drawHookTournament(ctx, shot, opts);
  const { project, cfg, log } = ctx;
  const { chars } = shotCast(shot, ctx.cast, ctx.world);
  const attempts: Attempt[] = [...(opts.previousAttempts ?? [])];
  const offset = attempts.length;
  const final = "shots/" + shot.id + ".png";
  const reportPath = "shots/.qa/" + shot.id + ".json";
  const retryLimit = () => Math.max(0, Math.min(30, Math.floor(Number.isFinite(cfg.qaRetries) ? cfg.qaRetries : 0))) + (isHookShot(shot) ? HOOK_EXTRA_RETRIES : 0);
  const rechecking = Boolean(offset === 0 && opts.recheck && project.has(final));
  const cap = opts.maxNew ?? Infinity;
  let budget = Math.min(cap, 1 + retryLimit() + Number(rechecking));
  for (let n = 0; n < budget; n++) {
    budget = Math.min(budget, cap, 1 + retryLimit() + Number(rechecking));
    if (n >= budget) break;
    const number = offset + n + 1;
    const out = "shots/.qa/" + shot.id + "-a" + number + ".png";
    const fallback = Boolean(cfg.editFallbackModel && (cfg.imageProvider === "local" || cfg.editFallbackModel !== cfg.editModel));
    const plan = number === 1 ? undefined : planRepair(attempts, chars.length > 0, n === budget - 1, fallback);
    // After an exhausted round deliberately vary the camera/composition rather than replay the same repair.
    if (offset > 0 && plan) {
      const approaches = [
        "Stage the key event as a direct, close view of its visible cause.",
        "Stage the same event from a clean side view with one dominant subject and minimal background.",
        "Show the essential evidence in a bold detail or reaction with its cause in the same scene.",
        "Use an alternate simple perspective, preserving the required characters, objects and action.",
      ];
      plan.fix += " New repair round: " + approaches[(number - 1) % approaches.length] + " Do not repeat the rejected composition.";
      if (plan.source && !project.has(plan.source.file)) {
        plan.source = undefined;
        if (plan.strategy === "repair") plan.strategy = "reframe";
      }
    }
    const strategy: RepairStrategy = number === 1 ? (rechecking ? "recheck" : "initial") : plan!.strategy;
    const a: Attempt = { attempt: number, mode: plan?.mode ?? (chars.length ? "sheet" : "text"), strategy, file: out, fix: plan?.fix, review: null };
    log(`[QA ${shot.id} attempt ${number}] ${strategy} · mode=${a.mode} · candidate=${out}\nRepair instructions: ${plan?.fix || "(initial / recheck)"}\nAlternative visual: ${plan?.visual || "(original)"}${plan?.source ? "\nRepair source: " + plan.source.file : ""}`);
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
      await saveProgress(project, reportPath, shot, attempts);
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
    await saveProgress(project, reportPath, shot, attempts);
    const r = a.review;
    log(`[QA ${shot.id} attempt ${number}] ${r ? panelDecision(r, cfg.qaThreshold) : "UNVERIFIED: " + a.error}`);
    if (r?.pass) {
      log("  ✓ " + shot.id + ": " + (number > 1 ? "fixed on attempt " + number + " (score " + r.score + ")" : "art check passed (" + r.score + "/10)"));
      break;
    }
    if (!r) break;
    if (n + 1 < budget) log("  ↻ " + shot.id + ": " + (r.issues.join(", ") || "low criterion score") + " (score " + r.score + ") → escalating repair");

  }

  const passed = attempts.find((a) => a.review?.pass);
  const best = passed ?? attempts.reduce((b, a) => score(a) > score(b) ? a : b, attempts[0]!);
  const report: QAReport = { version: PANEL_QA_VERSION, shotId: shot.id, passed: Boolean(passed), chosen: best.attempt, score: best.review?.score ?? null, attempts };
  if (passed) await fs.copyFile(project.p(passed.file), project.p(final));
  else {
    await project.remove(final);
    log("  ⚠ " + shot.id + ": repair round finished after " + attempts.length + " total attempt(s); no panel accepted yet");
  }
  await project.writeJson(reportPath, report);
  return report;
}
const score = (a: Attempt) => a.review ? a.review.score - a.review.issues.length * 2 : -1;


/** Compete across ideas first, then polish the strongest validated one. Never trade evidence for easy geometry. */
export async function drawHookTournament(ctx: PanelContext, original: Shot, opts: RepairRoundOptions = {}): Promise<QAReport> {
  const { project, cfg, log } = ctx;
  const final = "shots/" + original.id + ".png";
  const reportPath = "shots/.qa/" + original.id + ".json";
  const attempts: Attempt[] = [...(opts.previousAttempts ?? [])];
  const offset = attempts.length;
  const rechecking = Boolean(offset === 0 && opts.recheck && project.has(final));
  const limit = () => Math.max(HOOK_CONCEPT_COUNT + HOOK_POLISH_COUNT, 1 + HOOK_EXTRA_RETRIES + Math.max(0, Math.min(30, Math.floor(Number.isFinite(cfg.qaRetries) ? cfg.qaRetries : 0)))) + Number(rechecking);
  const cap = opts.maxNew ?? Infinity;
  let budget = Math.min(cap, limit());
  let concepts: HookConcept[] = [];
  let conceptDraws = 0;
  let polishDraws = 0;
  let champion: Attempt | undefined;
  let ranking: QAReport["ranking"];
  const eligible = () => attempts.filter((a) => a.review?.pass);
  const rank = async () => {
    const passing = eligible();
    if (!passing.length) return undefined;
    ranking = await rankHookImages(ctx, original, passing.map((a) => ({ attempt: a.attempt, file: a.file, score: a.review!.score, hookCriteria: a.review!.hookCriteria })));
    return passing.find((a) => a.attempt === ranking!.winner);
  };
  log("  🎯 hook tournament: " + HOOK_CONCEPT_COUNT + " distinct concepts, " + HOOK_POLISH_COUNT + " polish variants, up to " + budget + " attempts");
  for (let n = 0; n < budget; n++) {
    budget = Math.min(budget, cap, limit());
    if (n >= budget) break;
    const existing = n === 0 && rechecking;
    const canEscalate = Boolean(cfg.editFallbackModel && (cfg.imageProvider === "local" || cfg.editFallbackModel !== cfg.editModel));
    let concept: HookConcept;
    let strategy: RepairStrategy;
    let source: Attempt | undefined;
    let fix: string;
    if (existing) {
      concept = { approach: "existing image", visual: original.visual, evidence: "Specific visible evidence of the opening claim.", characters: original.characters, location: original.location };
      strategy = "recheck";
      fix = "";
    } else {
      // Always explore all initial concepts, even if the first receives a perfect score.
      if (conceptDraws >= HOOK_CONCEPT_COUNT && eligible().length && !champion) champion = await rank();
      if (champion) {
        if (polishDraws >= HOOK_POLISH_COUNT) break;
        concept = champion.concept!;
        source = champion;
        strategy = "hook-polish";
        fix = polishDraws++ === 0
          ? "Make the exact premise evidence more prominent; intensify contrast and emotional expression. Preserve the evidence, identities and story event."
          : "Make the focal evidence instantly legible at thumbnail size; remove only distracting background detail and strengthen the visual impact. Preserve the evidence, identities and story event.";
      } else {
        if (!concepts.length) {
          const feedback = attempts.filter((a) => a.concept).map((a) => a.concept!.approach + ": " + a.concept!.visual + " — " + (a.review?.issues.join(", ") || a.error || a.review?.notes || "not selected"));
          concepts = await planHookConcepts(ctx, original, feedback.slice(-6));
        }
        concept = concepts.shift()!;
        conceptDraws++;
        strategy = n === budget - 1 && canEscalate ? "escalate" : "hook-concept";
        fix = "Make this specific premise evidence the dominant visual focus: " + concept.evidence + ". Arresting composition and emotional punch. Preserve all essential evidence even if the staging is simpler.";
      }
    }
    const shot = applyHookConcept(original, concept);
    const number = offset + n + 1;
    const out = "shots/.qa/" + original.id + "-a" + number + ".png";
    const a: Attempt = { attempt: number, mode: shot.characters.length ? "sheet" : "text", strategy, concept, file: out, fix, review: null };
    log(`[QA ${original.id} attempt ${number}] ${strategy} · candidate=${out}\nConcept: ${concept.approach}\nVisual: ${concept.visual}\nRequired evidence: ${concept.evidence}\nRepair instructions: ${fix}${source ? "\nRepair source: " + source.file : ""}`);
    await project.remove(out);
    try {
      if (existing) await project.write(out, await fs.readFile(project.p(final)));
      else if (source && (cfg.editModel || (canEscalate && n === budget - 1))) {
        a.mode = (await repairPanel(ctx, shot, source.file, { out, fix, escalate: canEscalate && n === budget - 1 })).mode;
      } else {
        a.mode = (await drawPanelWith(ctx, shot, { out, fix, reframe: true, escalate: strategy === "escalate" })).mode;
      }
    } catch (e) {
      if (e instanceof StoppedError) throw e;
      a.error = "Generation: " + (e as Error).message.slice(0, 180);
      attempts.push(a);
      await saveProgress(project, reportPath, original, attempts);
      log("  ⚠ hook " + a.attempt + ": " + a.error);
      continue;
    }
    for (let check = 0; check < 2; check++) {
      try {
        a.review = await reviewPanel(ctx, shot, project.p(out), concept);
        a.error = undefined;
        break;
      } catch (e) {
        if (e instanceof StoppedError) throw e;
        a.error = (e as Error).message.slice(0, 200);
        log("  ⚠ hook QA unavailable; " + (check === 0 ? "retrying review" : "candidate unverified"));
      }
    }
    attempts.push(a);
    await saveProgress(project, reportPath, original, attempts);
    log(`[QA ${original.id} attempt ${number}] ${a.review ? panelDecision(a.review, cfg.qaThreshold) : "UNVERIFIED: " + a.error}`);
    log("  🎯 hook " + a.attempt + " [" + concept.approach + "/" + strategy + "]: " +
      (a.review ? (a.review.pass ? "eligible" : "rejected (" + (a.review.issues.join(", ") || "low criteria") + ")") + " · hook merit " + hookMerit(a.review.hookCriteria) : "unverified"));
    if (!a.review) break; // an unavailable judge cannot be fixed by more drawings
  }
  const winner = await rank();
  const best = winner ?? attempts.reduce((a, b) => score(b) > score(a) ? b : a, attempts[0]!);
  const report: QAReport = { version: HOOK_QA_VERSION, shotId: original.id, passed: Boolean(winner),
    chosen: best.attempt, score: best.review?.score ?? null, attempts, ranking };
  if (winner) {
    await fs.copyFile(project.p(winner.file), project.p(final));
    log("  ✓ " + original.id + ": hook tournament winner " + winner.attempt + "/" + attempts.length + " — " + ranking!.reason);
  } else {
    await project.remove(final);
    log("  ⚠ " + original.id + ": no hook passed the strict premise/impact gate in this round");
  }
  await project.writeJson(reportPath, report);
  return report;
}


/**
 * Autonomous production loop. The configured retry budget is per round, never a quality cutoff.
 * Carry rejected candidates and their critiques forward; the round functions retain their
 * escalation rules and publish only verified panels. Provider failures are not quality failures:
 * if the round ends without a verdict, return its report so production can surface the error
 * rather than spend indefinitely on drawings that cannot be checked.
 */
export async function drawPanelUntilAccepted(
  ctx: PanelContext, shot: Shot, opts: { recheck?: boolean; shouldStop?: () => boolean } = {},
): Promise<QAReport> {
  const { project, log } = ctx;
  const reportPath = "shots/.qa/" + shot.id + ".json";
  let history: Attempt[] = [];
  if (opts.recheck && project.has(reportPath)) {
    try {
      const prior = await project.readJson<QAReport>(reportPath);
      if (prior.version === requiredPanelVersion(shot) && !prior.passed && Array.isArray(prior.attempts) &&
          prior.attempts.every((a, i) => a.attempt === i + 1)) history = prior.attempts;
    } catch { /* old or incomplete report: start with a fresh round */ }
  }
  const max = maxPanelAttempts(ctx.cfg);
  for (let round = 1; ; round++) {
    if (opts.shouldStop?.()) throw new StoppedError();
    const previousCount = history.length;
    if (previousCount >= max) return keepBestAttempt(ctx, shot, history, max);
    const report = await drawSupervisedPanel(ctx, shot, {
      recheck: round === 1 && opts.recheck, previousAttempts: history, maxNew: max - previousCount,
    });
    if (opts.shouldStop?.()) throw new StoppedError();
    if (report.passed) return report;
    const newAttempts = report.attempts.slice(previousCount);
    // The existing provider retries/fallback have been exhausted. Never call this a passed panel,
    // but do not spin forever on an unavailable model, invalid key or failed image transport.
    if (!newAttempts.length || !newAttempts.at(-1)?.review) {
      log("  ⚠ " + shot.id + ": image generation or QA unavailable; no rejected panel accepted");
      return report;
    }
    history = report.attempts;
    if (history.length >= max) return keepBestAttempt(ctx, shot, history, max);
    log("  ↻ " + shot.id + ": still below standard after " + history.length +
      " attempt(s) — automatically continuing repair round " + (round + 1));
  }
}

/** Drawings per image before the best one is used anyway (STORYTELLER_MAX_ATTEMPTS, default 20). */
export function maxPanelAttempts(cfg: { maxPanelAttempts?: number }) {
  const n = Math.floor(Number(cfg.maxPanelAttempts));
  return Number.isFinite(n) && n >= 1 ? n : 20;
}

/**
 * Endless redraws cost money and never finish the film: after the cap, the best-scoring reviewed attempt goes in.
 * Best = highest score minus 2 per issue (as within a round); for the hook, hook merit breaks ties.
 */
export async function keepBestAttempt(ctx: PanelContext, shot: Shot, attempts: Attempt[], max: number): Promise<QAReport> {
  const { project, log } = ctx;
  const reviewed = attempts.filter((a) => a.review && project.has(a.file));
  const hook = isHookShot(shot);
  const rank = (a: Attempt) => score(a) * 1000 + (hook ? hookMerit(a.review?.hookCriteria) : 0);
  const best = reviewed.reduce<Attempt | undefined>((b, a) => (!b || rank(a) > rank(b) ? a : b), undefined);
  const report: QAReport = {
    version: requiredPanelVersion(shot), shotId: shot.id, passed: false, bestOf: Boolean(best),
    chosen: best?.attempt ?? 0, score: best?.review?.score ?? null, attempts,
  };
  const final = "shots/" + shot.id + ".png";
  if (best) {
    await fs.copyFile(project.p(best.file), project.p(final));
    log("  ⚑ " + shot.id + ": " + attempts.length + "/" + max + " attempts used; keeping the best one, attempt " + best.attempt +
      " (score " + best.review!.score + (best.review!.issues.length ? ", " + best.review!.issues.join(", ") : "") + ")");
  } else {
    await project.remove(final);
    log("  ⚠ " + shot.id + ": " + attempts.length + " attempts and none could be reviewed; no panel accepted");
  }
  await project.writeJson("shots/.qa/" + shot.id + ".json", report);
  return report;
}

/**
 * After every drawing: the report so far (not passed yet, best attempt so far as "chosen"), so the Studio shows each
 * try as soon as it is reviewed instead of only at the end of a round (a hook round is up to ~11 drawings).
 */
async function saveProgress(project: PanelContext["project"], reportPath: string, shot: Shot, attempts: Attempt[]) {
  const hook = isHookShot(shot);
  const rank = (a: Attempt) => score(a) * 1000 + (hook ? hookMerit(a.review?.hookCriteria) : 0);
  const best = attempts.reduce<Attempt | undefined>((b, a) => (!b || rank(a) > rank(b) ? a : b), undefined);
  const report: QAReport = {
    version: requiredPanelVersion(shot), shotId: shot.id, passed: false, inProgress: true,
    chosen: best?.attempt ?? 0, score: best?.review?.score ?? null, attempts: [...attempts],
  };
  try {
    await project.writeJson(reportPath, report);
  } catch {
    /* a progress snapshot must never stop the drawing */
  }
}
