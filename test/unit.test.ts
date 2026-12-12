import { describe, expect, it } from "vitest";
import { extractJson } from "../src/providers/deepinfra.js";
import { sanitize } from "../src/directors/storyboard-director.js";
import { editTimeline, TAIL_PAD } from "../src/directors/film-editor.js";
import { buildAss, zoompan } from "../src/engine/render.js";
import { loadConfig } from "../src/config.js";
import { panelPrompt } from "../src/prompts.js";
import { StoryBibleSchema, StoryboardSchema, StyleSchema } from "../src/types.js";
import { BIBLE, BOARD, SCRIPT, STYLE } from "./fake-deepinfra.js";

const bible = StoryBibleSchema.parse(BIBLE);
const style = StyleSchema.parse(STYLE);
const board = StoryboardSchema.parse(BOARD);

describe("extractJson", () => {
  it("handles fences and surrounding prose", () => {
    expect(extractJson('Sure!\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('blah {"a":{"b":2}} trailing')).toEqual({ a: { b: 2 } });
  });
  it("throws without an object", () => expect(() => extractJson("nope")).toThrow());
});

describe("storyboard sanitize", () => {
  it("renumbers shots and drops unknown characters/locations", () => {
    const s = sanitize(board, SCRIPT, bible);
    expect(s.shots.map((x) => x.id)).toEqual(["shot_001", "shot_002", "shot_003", "shot_004", "shot_005", "shot_006"]);
    expect(s.shots[2]!.characters).toEqual(["daniel"]);
  });
  it("rejects storyboards that drop the script", () => {
    const short = { shots: [board.shots[0]!] };
    expect(() => sanitize(short, SCRIPT, bible)).toThrow(/dropped/);
  });
  it("coerces unknown enums instead of failing", () => {
    const b = StoryboardSchema.parse({ shots: [{ ...BOARD.shots[0], camera: "dollyZoom", shotType: "weird" }] });
    expect(b.shots[0]!.camera).toBe("slowPushIn");
    expect(b.shots[0]!.shotType).toBe("medium");
  });
});

describe("film editor", () => {
  it("times shots from real narration durations", () => {
    const s = sanitize(board, SCRIPT, bible);
    const clips = s.shots.map((x, i) => ({ shotId: x.id, file: x.narration ? `audio/${x.id}.wav` : null, duration: x.narration ? 1 + i : 0 }));
    const tl = editTimeline("p", s, clips, loadConfig({ apiKey: "k" }));
    expect(tl.shots[0]!.duration).toBeCloseTo(Math.max(2, 1 + TAIL_PAD));
    expect(tl.shots[4]!.duration).toBeCloseTo(5 + TAIL_PAD);
    expect(tl.shots[5]!.audio).toBeNull();
    expect(tl.shots[5]!.duration).toBe(1.5);
    expect(tl.shots[1]!.start).toBeCloseTo(tl.shots[0]!.duration);
    expect(tl.duration).toBeCloseTo(tl.shots.reduce((a, x) => a + x.duration, 0));
  });
});

describe("render helpers", () => {
  it("builds zoompan expressions", () => {
    expect(zoompan("slowPushIn", false, 90, 1080, 1920, 30, "smooth")).toContain("z='1+0.12*(on/89)'");
    expect(zoompan("panLeft", false, 90, 1080, 1920, 30, "stepped")).toContain("floor(on/5)");
    expect(zoompan("static", true, 90, 1080, 1920, 30, "smooth")).toContain("sin(on*2.9)");
  });
  it("writes ASS captions", () => {
    const s = sanitize(board, SCRIPT, bible);
    const tl = editTimeline("p", s, s.shots.map((x) => ({ shotId: x.id, file: null, duration: 0 })), loadConfig({ apiKey: "k" }));
    const ass = buildAss(tl);
    expect(ass).toContain("PlayResY: 1920");
    expect(ass.match(/^Dialogue:/gm)).toHaveLength(5);
  });
});

describe("prompts", () => {
  it("references the model sheet order and stays manga", () => {
    const shot = sanitize(board, SCRIPT, bible).shots[2]!;
    const p = panelPrompt(style, shot, [{ id: "daniel", name: "Daniel", prompt: "Daniel: lean", master: "m" }], { id: "f", name: "factory", prompt: "factory", reference: "r" }, true);
    expect(p).toMatch(/left to right: Daniel, the factory/);
    expect(p).toMatch(/manga panel/);
    expect(p).toMatch(/red accent/);
  });
});
