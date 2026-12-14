import { describe, expect, it } from "vitest";
import { BASE_SYSTEM } from "../src/directors/storyboard-director.js";
import { DYNAMIC_POSE, NO_TEXT, REF_IDENTITY_ONLY, panelPrompt } from "../src/prompts.js";
import { ShotSchema, StyleSchema } from "../src/types.js";
import { STYLE } from "./fake-deepinfra.js";

const style = StyleSchema.parse(STYLE);
const shot = (o: object) => ShotSchema.parse({ id: "shot_004", narration: "x", visual: "the researcher at the monitors", camera: "drift", shotType: "medium", ...o });
const maya = [{ id: "maya", name: "Maya", prompt: "Maya: short black hair, grey hoodie", master: "m" }];

describe("dynamic staging: characters act, they don't pose for the camera", () => {
  it("the storyboard director must give every character shot an angle and acting, and vary them", () => {
    expect(BASE_SYSTEM).toMatch(/DYNAMIC STAGING/);
    expect(BASE_SYSTEM).toMatch(/"angle":string,"acting":string/);
    expect(BASE_SYSTEM).toMatch(/looks straight into the camera in AT MOST one shot besides the hook/);
    expect(BASE_SYSTEM).toMatch(/Never repeat the same angle or the same framing of the same character in two shots in a row/);
    expect(BASE_SYSTEM).toMatch(/never ask for exact words, numbers or quotes on screens/);
    expect(BASE_SYSTEM).toMatch(/Never split screens/);
  });

  it("old storyboards without angle/acting still load", () => {
    const s = shot({});
    expect(s.angle).toBe("");
    expect(s.acting).toBe("");
  });

  it("the panel prompt carries the angle and the acting, and asks for a dynamic pose", () => {
    const p = panelPrompt(style, shot({ angle: "low angle from behind her left shoulder, she faces the wall of screens", acting: "recoils, hand over mouth, eyes wide in horror" }), maya, undefined, "sheet", undefined, { separate: true });
    expect(p).toContain("camera: low angle from behind her left shoulder, she faces the wall of screens");
    expect(p).toContain("acting: recoils, hand over mouth, eyes wide in horror");
    expect(p).toContain(DYNAMIC_POSE);
    expect(p.indexOf("camera: low angle")).toBeLessThan(p.indexOf("the researcher at the monitors")); // angle before the scene, so it weighs more
  });

  it("references are used for identity only, never for the front-facing pose (both reference modes)", () => {
    const separate = panelPrompt(style, shot({}), maya, undefined, "sheet", undefined, { separate: true });
    const sheet = panelPrompt(style, shot({}), maya, undefined, "sheet");
    for (const p of [separate, sheet]) expect(p).toContain(REF_IDENTITY_ONLY);
  });

  it("no readable text in any image; the hook keeps its own look-at-the-viewer rules", () => {
    expect(panelPrompt(style, shot({}), maya, undefined, "text")).toContain(NO_TEXT);
    const hook = panelPrompt(style, shot({ id: "shot_001", loop: "hook" }), maya, undefined, "text");
    expect(hook).toContain(NO_TEXT);
    expect(hook).not.toContain(DYNAMIC_POSE); // the hook may stare straight at the viewer
    expect(panelPrompt(style, shot({}), [], undefined, "text")).not.toContain(DYNAMIC_POSE); // no people, no acting
  });

  it("never brings comic-page words into the image prompt", () => {
    const p = panelPrompt(style, shot({ angle: "over the shoulder", acting: "slams the desk" }), maya, undefined, "sheet", undefined, { separate: true });
    expect(p).not.toMatch(/\bpanels?\b|page layout|gutter|speech bubble|split screen/i);
  });
});
