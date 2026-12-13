import { describe, expect, it } from "vitest";
import { dynamize } from "../src/directors/film-editor.js";
import { effectFilters } from "../src/engine/render.js";
import { panelPrompt, withoutPanelWords } from "../src/prompts.js";
import { ShotSchema, StyleSchema, type TimelineShot } from "../src/types.js";
import { STYLE } from "./fake-deepinfra.js";

const style = StyleSchema.parse(STYLE);
const shot = (o: object) => ShotSchema.parse({ narration: "x", visual: "v", camera: "drift", shotType: "closeup", ...o });

describe("the film opens hard on the first panel", () => {
  it("the editor never fades or flashes into shot 1", () => {
    for (const loop of ["hook", "open"] as const) {
      const out = dynamize([shot({ id: "shot_001", loop, transition: "flash", effects: ["flash", "grain"] }), shot({ id: "shot_002", loop: "cliffhanger", transition: "flash", effects: ["flash"] })]);
      expect(out[0]!.transition).toBe("cut");
      expect(out[0]!.effects).not.toContain("flash");
      expect(out[1]!.effects).toContain("flash"); // later shots keep their flash
    }
  });

  it("the ffmpeg renderer adds no fade-in or white flash at 0:00", () => {
    const base = { id: "shot_001", duration: 3, image: "", audio: null, camera: "drift", effects: ["flash"], caption: "", speech: 2, shotType: "closeup" } as unknown as TimelineShot;
    for (const transition of ["fade", "flash"] as const) {
      const first = effectFilters({ ...base, start: 0, transition }, 24).join(",");
      expect(first).not.toMatch(/fade=t=in/);
      const later = effectFilters({ ...base, start: 3, transition }, 24).join(",");
      expect(later).toMatch(/fade=t=in/);
    }
  });
});

describe("hook panel", () => {
  it("throws every attention trick at the first panel, in the film's style", () => {
    const hook = panelPrompt(style, shot({ id: "shot_001", loop: "hook" }), [], undefined, "text");
    expect(hook).toMatch(/SCROLL-STOPPING OPENING IMAGE/);
    expect(hook).toMatch(/red accent used ONLY on that focal point/);
    expect(hook).toMatch(/extreme contrast/);
    expect(hook.indexOf("SCROLL-STOPPING")).toBeLessThan(hook.indexOf(". v.")); // before the scene, so it weighs most
    expect(hook.startsWith(withoutPanelWords(style.promptPrefix))).toBe(true); // still the film's own art style first (minus panel words)
    expect(hook.startsWith("manga illustration, seinen noir")).toBe(true);
  });
  it("leaves the other panels alone", () => {
    expect(panelPrompt(style, shot({ id: "shot_002", loop: "open" }), [], undefined, "text")).not.toMatch(/SCROLL-STOPPING/);
  });
});
