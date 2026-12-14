import { z } from "zod";
import { StoppedError } from "../providers/deepinfra.js";
import { thumbnailJpeg } from "../engine/ffmpeg.js";
import { firstSentence } from "../remotion/opener.js";
import type { Shot } from "../types.js";
import { filmStyleContract } from "../prompts.js";
import type { PanelContext } from "./panel-artist.js";

export const HOOK_CONCEPT_COUNT = 3;
export const HOOK_POLISH_COUNT = 2;
const rating = z.coerce.number().min(0).max(10);
export const HookCriteriaSchema = z.object({
  premise: rating, evidence: rating, distinctiveness: rating,
  emotionalImpact: rating, curiosity: rating, thumbnail: rating,
});
export type HookCriteria = z.infer<typeof HookCriteriaSchema>;
export const HOOK_MIN = { premise: 9, evidence: 9, distinctiveness: 9, emotionalImpact: 8, curiosity: 8, thumbnail: 8 } as const;

export const HookAssessmentSchema = z.object({
  hookCriteria: HookCriteriaSchema,
  visibleEvidence: z.string().trim().min(1),
  genericPremise: z.boolean(),
  missingPremiseEvidence: z.boolean(),
});
export type HookAssessment = z.infer<typeof HookAssessmentSchema>;

/** Separate from technical QA: evidence and distinctiveness cannot be averaged away. */
export function hookIssues(assessment: HookAssessment): string[] {
  const c = assessment.hookCriteria;
  const issues: string[] = [];
  if (assessment.genericPremise || c.distinctiveness < HOOK_MIN.distinctiveness || c.premise < HOOK_MIN.premise) issues.push("generic_premise");
  if (assessment.missingPremiseEvidence || c.evidence < HOOK_MIN.evidence || /^(none|no evidence|n\/a|nothing|unknown)[.!]?$/i.test(assessment.visibleEvidence.trim())) issues.push("missing_impossible_visual");
  if (c.emotionalImpact < HOOK_MIN.emotionalImpact || c.curiosity < HOOK_MIN.curiosity || c.thumbnail < HOOK_MIN.thumbnail) issues.push("weak_hook");
  return issues;
}

export function hookMerit(c: HookCriteria | undefined): number {
  return c ? 3 * c.premise + 3 * c.evidence + 2 * c.distinctiveness + 2 * c.emotionalImpact + 2 * c.curiosity + c.thumbnail : -1;
}

const ConceptSchema = z.object({
  approach: z.string().trim().min(1),
  visual: z.string().trim().min(20),
  evidence: z.string().trim().min(5),
  characters: z.array(z.string()),
  location: z.string().nullable().optional(),
});
export type HookConcept = z.infer<typeof ConceptSchema>;
const ConceptsSchema = z.object({ concepts: z.array(ConceptSchema).length(HOOK_CONCEPT_COUNT) });
const SYSTEM = "You are the opening-image director for a short-form illustrated film. Design THREE fundamentally different, filmable, high-impact first-frame visual concepts for the exact opening narration. " +
  "Each must visually communicate the distinctive premise, conflict, extraordinary fact or impossible relationship. Show the problem, not the room. " +
  "For 'AI talks to a dead person', show both the AI and visible evidence of the deceased person in the same scene; a laptop, empty chair, timestamp or frightened face alone is generic. " +
  "For realistic or educational stories, show a striking story-specific contradiction, fact, action or stake, never invent a paranormal event or misleading evidence. " +
  "Do not spoil a later twist or invent plot facts. A symbolic depiction is allowed if clearly faithful to the opening premise. " +
  "Make each concept genuinely different: a direct confrontation, a striking piece of physical evidence, or a dramatic action/reaction with the actual cause visible. " +
  "One coherent image, simple enough for the image model, emotionally charged, bold readable focal point at phone size. Preserve the approved art style; dark quiet top area for the first narration sentence, no text drawn in the image. " +
  "Use only known character/location IDs. Do not copy the existing camera angle if it makes the idea weaker. No narration changes. " +
  'JSON: {"concepts":[{"approach":string,"visual":string,"evidence":string,"characters":string[],"location":string|null}]}';

export async function planHookConcepts(ctx: PanelContext, shot: Shot, feedback: string[] = []): Promise<HookConcept[]> {
  const { di, project, cast, world, style, log } = ctx;
  const script = project.has("script.txt") ? await project.readText("script.txt") : shot.narration;
  const prompt = [
    "FIRST NARRATION SENTENCE (immutable, displayed over frame zero): " + firstSentence(shot.narration),
    "Full shot narration: " + shot.narration,
    "STORY CONTEXT: " + script.slice(0, 4000),
    "Original storyboard (can be replaced visually): " + shot.visual,
    filmStyleContract(style),
    "Known characters: " + cast.characters.map((c) => c.id + ": " + c.prompt).join(" | "),
    "Known locations: " + world.locations.map((l) => l.id + ": " + l.prompt).join(" | "),
    feedback.length ? "Previously attempted concepts and defects; do not repeat these: " + feedback.join(" | ") : "",
  ].filter(Boolean).join("\n");
  try {
    const result = await di.chatJSON(SYSTEM, prompt, ConceptsSchema, { temperature: 0.8, label: "hook concepts", attempts: 2 });
    const chars = new Set(cast.characters.map((c) => c.id)), locs = new Set(world.locations.map((l) => l.id));
    const unique = new Set(result.concepts.map((c) => c.visual.toLowerCase().replace(/\s+/g, " ").trim()));
    if (unique.size !== HOOK_CONCEPT_COUNT || result.concepts.some((c) => feedback.some((prior) => prior.toLowerCase().includes(c.visual.toLowerCase())))) throw new Error("Hook concepts repeat an earlier composition");
    if (result.concepts.some((c) => c.characters.some((id) => !chars.has(id)) || (c.location && !locs.has(c.location)))) throw new Error("Hook concept uses unknown cast or location");
    return result.concepts;
  } catch (e) {
    if (e instanceof StoppedError) throw e;
    log("  ⚠ hook concept planner failed; trying three distinct premise-led framing strategies: " + (e as Error).message.slice(0, 120));
    // Still pass the strict visual gate: no fallback concept is automatically accepted.
    const options = [
      ["direct conflict", "Show the specific extraordinary event or central conflict directly, at its most arresting instant."],
      ["visible proof", "Show a bold close view of concrete, unmistakable evidence of the specific premise, with the cause visible."],
      ["action and reaction", "Show a dramatic action or emotional reaction together with its actual story-specific cause in one coherent image."],
    ];
    return options.map(([approach, visual]) => ({
      approach: approach!, visual: visual! + " Depict the premise of this opening narration in a single image: " + firstSentence(shot.narration),
      evidence: "Specific visible evidence of the opening claim, not a generic setting.",
      characters: [...shot.characters], location: shot.location,
    }));
  }
}

export function applyHookConcept(shot: Shot, concept: HookConcept): Shot {
  return { ...shot, visual: concept.visual, angle: "", acting: "", characters: [...new Set(concept.characters)],
    location: concept.location ?? undefined, loop: "hook" };
}

export interface RankedHook {
  attempt: number;
  file: string;
  hookCriteria?: HookCriteria;
  score: number;
}
const RankingSchema = z.object({ winner: z.number().int().positive(), reason: z.string().trim().min(1) });

/** Comparative VL judge sees the actual rendered artwork, not concept scores or the original prompt. */
export async function rankHookImages(ctx: PanelContext, shot: Shot, candidates: RankedHook[]): Promise<{ winner: number; reason: string; method: "vision" | "scores" }> {
  if (!candidates.length) throw new Error("Cannot rank zero hook candidates");
  const ordered = [...candidates].sort((a, b) => hookMerit(b.hookCriteria) - hookMerit(a.hookCriteria) || b.score - a.score || a.attempt - b.attempt);
  const fallback = ordered[0]!;
  if (candidates.length === 1) return { winner: fallback.attempt, reason: "Only one candidate passed the strict hook gate.", method: "scores" };
  try {
    const parts: Parameters<PanelContext["di"]["visionJSON"]>[1] = [
      "HOOK COMPARISON. First narration sentence: " + firstSentence(shot.narration) + ". Select only one supplied candidate ID.",
    ];
    for (const candidate of candidates) parts.push({
      label: "CANDIDATE " + candidate.attempt,
      image: await thumbnailJpeg(ctx.project.p(candidate.file), 480),
    });
    const result = await ctx.di.visionJSON(
      "You are a ruthless short-form opening-frame selector. Compare the actual images. Which will most likely stop a cold viewer scrolling in the first second? Favor immediate story-specific evidence, distinctiveness, emotional punch, curiosity and legibility at phone size. Do not reward generic atmosphere or prettiness over the actual premise. Do not assume evidence that is not visible. The narration will be overlaid separately. Pick one candidate ID, not its index. JSON: {\"winner\":number,\"reason\":string}",
      parts, RankingSchema, { model: ctx.cfg.qaModel, label: "hook tournament ranking", attempts: 2 },
    );
    if (!candidates.some((a) => a.attempt === result.winner)) throw new Error("Ranker selected an unknown or rejected candidate");
    return { ...result, method: "vision" };
  } catch (e) {
    if (e instanceof StoppedError) throw e;
    ctx.log("  ⚠ hook comparative rank unavailable; selecting strongest independently verified hook");
    return { winner: fallback.attempt, reason: "Comparative rank unavailable; highest independently verified hook merit.", method: "scores" };
  }
}
