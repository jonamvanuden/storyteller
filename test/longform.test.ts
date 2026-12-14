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
      const text = user.split("IMMUTABLE SENTENCE IDS (assign exactly once, in order):\n")[1] ?? "";
      const sentences = [...text.matchAll(/^(S\d+): "/gm)].map((m) => m[1]!);
      const shots = [];
      for (let i = 0; i < sentences.length; i += 2) {
        shots.push({
          id: "x",
          sentenceIds: sentences.slice(i, i + 2),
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
  it("plans the film once, then storyboards every section (several at a time) knowing where it sits", async () => {
    const { di, labels, users } = fakeDirector();
    const n = splitSections(LONG).length; // ~1 minute of narration per section
    expect(n).toBe(6);
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" });
    expect(labels).toEqual(["storyboard plan", ...Array.from({ length: n }, (_, i) => `storyboard ${i + 1}/${n}`)]);
    expect(StoryboardSchema.safeParse(board).success).toBe(true);
    expect(normalizeText(board.shots.map((s) => s.narration).join(" "))).toBe(normalizeText(LONG));
    expect(board.shots.map((s) => s.id)).toEqual(board.shots.map((_, i) => `shot_${String(i + 1).padStart(3, "0")}`));
    const loops = board.shots.map((s) => s.loop);
    expect(loops[0]).toBe("hook");
    expect(loops.at(-1)).toBe("cliffhanger");
    expect(loops.filter((l) => l === "hook" || l === "cliffhanger").length).toBe(2);
    // every section sees the plan and how its neighbours end / begin
    expect(users[1]).not.toContain("PREVIOUS SECTION ENDS WITH");
    expect(users[1]).toContain("NEXT SECTION BEGINS WITH");
    expect(users[2]).toContain("PREVIOUS SECTION ENDS WITH");
    expect(users[2]).toContain("THIS SECTION: beat 2 (tense). Plant: q2. Pay off: q1.");
    expect(users[n]).toContain("It ends the film.");
    expect(users[n]).not.toContain("NEXT SECTION BEGINS WITH");
    // never the same camera across a section seam (the fake director uses "drift" everywhere)
    // each section here is 15 sentences = 8 shots from the fake director, so seams sit at 8, 16, ...
    for (let k = 8; k < board.shots.length; k += 8) expect(board.shots[k]!.camera).not.toBe(board.shots[k - 1]!.camera);
  });

  it("still storyboards when the plan fails", async () => {
    const { di, labels } = fakeDirector({ planFails: true });
    const logs: string[] = [];
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" }, (m) => logs.push(m));
    expect(labels.filter((l) => l.startsWith("storyboard ") && l !== "storyboard plan").length).toBe(splitSections(LONG).length);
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

describe("long-form storyboard never stalls on a section", () => {
  /** A director that drops text on the big section, but gets the halves right. */
  function droppingDirector(dropWhenOver: number) {
    const labels: string[] = [];
    const notes: boolean[] = [];
    const di = {
      async chatJSON(_s: string, user: string, schema: any, o: { label?: string }) {
        labels.push(o.label ?? "");
        if (o.label === "storyboard plan") throw new Error("no plan");
        notes.push(user.includes("EVERY supplied sentence ID must appear exactly once"));
        const text = user.split("IMMUTABLE SENTENCE IDS (assign exactly once, in order):\n")[1] ?? "";
        const sentences = [...text.matchAll(/^(S\d+): "/gm)].map((m) => m[1]!);
        const keep = sentences.length > dropWhenOver ? sentences.slice(0, Math.floor(sentences.length / 2)) : sentences; // drops half
        return schema.parse({ shots: keep.map((n) => ({ id: "x", sentenceIds: [n], visual: "p", characters: [], shotType: "medium", camera: "drift", effects: [], transition: "cut", minDuration: 2, loop: "open" })) });
      },
    };
    return { di: di as any, labels, notes };
  }

  it("retries with a note on what was dropped, then splits the section in halves", async () => {
    const { di, labels, notes } = droppingDirector(8); // sections of 15 sentences fail, halves (7-8) pass
    const logs: string[] = [];
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" }, (m) => logs.push(m));
    expect(normalizeText(board.shots.map((s) => s.narration).join(" "))).toBe(normalizeText(LONG));
    expect(labels).toContain("storyboard 1/6 (retry)");
    expect(labels).toContain("storyboard 1/6a");
    expect(labels).toContain("storyboard 1/6b");
    expect(notes.some(Boolean)).toBe(true); // the retry was told what it dropped
    expect(logs.some((l) => l.includes("splitting it in two smaller halves"))).toBe(true);
  });

  it("falls back to plain shots when even the halves fail, instead of hanging or giving up", async () => {
    const { di } = droppingDirector(0); // drops half of everything, always
    const logs: string[] = [];
    const board = await storyboard(di, LONG, bible, style, { pacing: "normal" }, (m) => logs.push(m));
    expect(normalizeText(board.shots.map((s) => s.narration).join(" "))).toBe(normalizeText(LONG));
    expect(logs.some((l) => l.includes("using plain shots for these lines"))).toBe(true);
  });
});
