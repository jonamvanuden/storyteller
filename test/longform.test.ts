import { describe, expect, it } from "vitest";
import { allocateShots, fixSectionLoops, splitSections, storyboard } from "../src/directors/storyboard-director.js";
import { StoryBibleSchema, StoryboardSchema, StyleSchema, type Shot } from "../src/types.js";
import { normalizeText } from "../src/util.js";
import { BIBLE, STYLE } from "./fake-deepinfra.js";

const bible = StoryBibleSchema.parse(BIBLE);
const style = StyleSchema.parse(STYLE);

const WORDS = ["lantern", "river", "stranger", "letter", "bell", "storm", "mask", "key", "tower", "shadow"];
/** ~1,080 words: 6 paragraphs × 15 sentences × 12 words. */
const LONG = Array.from({ length: 6 }, (_, p) =>
  Array.from({ length: 15 }, (_, s) => `Daniel found the ${WORDS[(p + s) % WORDS.length]} near the factory in chapter ${p + 1} line ${s + 1}.`).join(" "),
).join("\n\n");

/** A fake director: answers the plan and storyboards exactly the section text it is given. */
function fakeDirector(opts: { planFails?: boolean } = {}) {
  const labels: string[] = [];
  const users: string[] = [];
  const di = {
    async chatJSON(_system: string, user: string, schema: any, o: { label?: string }) {
      labels.push(o.label ?? "");
      users.push(user);
      if (o.label === "storyboard plan") {
        if (opts.planFails) throw new Error("bad json");
        const n = (user.match(/^SECTION \d+:/gm) ?? []).length;
        return schema.parse({ sections: Array.from({ length: n }, (_, i) => ({ beat: `beat ${i + 1}`, mood: "tense", shots: 10 + i, plant: [`q${i + 1}`], payoff: i ? [`q${i}`] : [] })) });
      }
      const text = user.split(`THIS SECTION'S TEXT (storyboard exactly this):\n"""\n`)[1]!.split(`\n"""`)[0]!;
      const sentences = text.split(/(?<=\.)\s+/);
      const shots = [];
      for (let i = 0; i < sentences.length; i += 2) {
        shots.push({
          id: "x",
          narration: sentences.slice(i, i + 2).join(" "),
          visual: "panel",
          characters: ["daniel"],
          shotType: "medium",
          camera: "drift",
          effects: [],
          transition: "cut",
          minDuration: 2,
          // a careless director: every section opens with a hook and ends on a cliffhanger
          loop: i === 0 ? "hook" : i + 2 >= sentences.length ? "cliffhanger" : "closeOpen",
          question: "why",
        });
      }
      return schema.parse({ shots });
    },
  };
  return { di: di as any, labels, users };
}

describe("splitSections", () => {
  it("cuts only at sentence ends, prefers paragraphs, and keeps every word in order", () => {
    const sections = splitSections(LONG, 300);
    expect(sections.length).toBe(3);
    for (const s of sections) expect(s).toMatch(/\.$/);
    expect(normalizeText(sections.join(" "))).toBe(normalizeText(LONG));
    // 300 words falls mid-paragraph, so the section runs on to the paragraph end (2 × 180 words)
    expect(sections[0]!.endsWith("chapter 2 line 15.")).toBe(true);
  });
  it("folds a tiny tail into the last section", () => {
    const sections = splitSections(LONG + "\n\nThe end came quietly.", 300);
    expect(sections.length).toBe(3);
    expect(sections[2]!.endsWith("The end came quietly.")).toBe(true);
  });
  it("leaves a short script as one section", () => {
    expect(splitSections("One. Two. Three.", 300)).toEqual(["One. Two. Three."]);
  });
});

describe("allocateShots", () => {
  it("scales the plan to the budget", () => {
    const sections = ["a b c", "d e f", "g h i"];
    const plan = { sections: [{ shots: 10 }, { shots: 20 }, { shots: 10 }].map((s) => ({ beat: "", mood: "", plant: [], payoff: [], ...s })) };
    const out = allocateShots(sections, plan, 80);
    expect(out.reduce((a, b) => a + b, 0)).toBe(80);
    expect(out[1]).toBeGreaterThan(out[0]!);
  });
  it("falls back to word share without a usable plan", () => {
    const out = allocateShots(["a b c d e f", "g h i"], null, 30);
    expect(out).toEqual([20, 10]);
  });
});

describe("fixSectionLoops", () => {
  const shot = (loop: Shot["loop"]) => ({ loop }) as Shot;
  it("allows the hook only at the film start and the cliffhanger only at the film end", () => {
    const mid = fixSectionLoops([shot("hook"), shot("open"), shot("cliffhanger")], 1, 3).map((s) => s.loop);
    expect(mid).toEqual(["open", "open", "closeOpen"]);
    expect(fixSectionLoops([shot("open"), shot("open")], 0, 3).map((s) => s.loop)).toEqual(["hook", "open"]);
    expect(fixSectionLoops([shot("open"), shot("close")], 2, 3).map((s) => s.loop)).toEqual(["open", "cliffhanger"]);
  });
});

describe("long-form storyboard", () => {
  it("plans the film once, then storyboards each section in order with the previous shots", async () => {
    const { di, labels, users } = fakeDirector();
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" });
    expect(labels).toEqual(["storyboard plan", "storyboard 1/3", "storyboard 2/3", "storyboard 3/3"]);
    expect(StoryboardSchema.safeParse(board).success).toBe(true);
    expect(normalizeText(board.shots.map((s) => s.narration).join(" "))).toBe(normalizeText(LONG));
    expect(board.shots.map((s) => s.id)).toEqual(board.shots.map((_, i) => `shot_${String(i + 1).padStart(3, "0")}`));
    const loops = board.shots.map((s) => s.loop);
    expect(loops[0]).toBe("hook");
    expect(loops.at(-1)).toBe("cliffhanger");
    expect(loops.filter((l) => l === "hook" || l === "cliffhanger").length).toBe(2);
    // sections 2 and 3 see the plan and the tail of the previous section
    expect(users[1]).not.toContain("PREVIOUS SHOTS");
    expect(users[2]).toContain("PREVIOUS SHOTS (end of section 1)");
    expect(users[2]).toContain("THIS SECTION: beat 2 (tense). Plant: q2. Pay off: q1.");
    expect(users[3]).toContain("It ends the film.");
  });

  it("still storyboards when the plan fails", async () => {
    const { di, labels } = fakeDirector({ planFails: true });
    const logs: string[] = [];
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" }, (m) => logs.push(m));
    expect(labels.filter((l) => l.startsWith("storyboard ") && l !== "storyboard plan").length).toBe(3);
    expect(normalizeText(board.shots.map((s) => s.narration).join(" "))).toBe(normalizeText(LONG));
    expect(logs.some((l) => l.includes("film plan failed"))).toBe(true);
  });

  it("keeps a short script on the single-call path", async () => {
    const { di, labels } = fakeDirector();
    const short = LONG.split("\n\n")[0]!; // 180 words → well under the long-form threshold
    await storyboard(di, short, bible, style, { pacing: "normal" }).catch(() => {});
    expect(labels).toEqual(["storyboard"]);
  });
});
