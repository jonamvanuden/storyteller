import { describe, expect, it } from "vitest";
import { captionAfterOpener, editTimeline, openerLine } from "../src/directors/film-editor.js";
import { loadConfig } from "../src/config.js";
import { ShotSchema } from "../src/types.js";
import { BIBLE } from "./fake-deepinfra.js";

const shot = (o: object) => ShotSchema.parse({ id: "shot_001", narration: "", visual: "v", camera: "drift", shotType: "closeup", ...o });

describe("shot 1 opens with the first narration line, not the story's title", () => {
  it("the opener is the first sentence of shot 1's narration", () => {
    expect(openerLine(shot({ narration: "Our AI talks to a dead woman every night at 3:12. Her name was Lena Hart." }))).toBe("Our AI talks to a dead woman every night at 3:12.");
    expect(openerLine(shot({ narration: "Our AI talks to a dead woman." }))).toBe("Our AI talks to a dead woman.");
    expect(openerLine(shot({ narration: "" }))).toBeUndefined(); // a silent first shot: the title card falls back to the title
  });

  it("the timeline carries the opener next to the title and the hook question", () => {
    const board = { shots: [shot({ narration: "Our AI talks to a dead woman every night at 3:12. Her name was Lena Hart.", hookText: "Who is it talking to?" }), shot({ id: "shot_002", narration: "She built it." })] };
    const tl = editTimeline("p", board as any, board.shots.map((s) => ({ shotId: s.id, file: null, duration: 0 })), loadConfig({ apiKey: "k" }), { bible: { ...BIBLE, title: "Session Zero" } as any });
    expect(tl.opener).toBe("Our AI talks to a dead woman every night at 3:12.");
    expect(tl.title).toBe("Session Zero");
    expect(tl.hook).toBe("WHO IS IT TALKING TO?");
  });

  it("shot 1's caption leaves the opener out (it is already at the top)", () => {
    expect(captionAfterOpener("Our AI talks to a dead woman every night at 3:12. Her name was Lena Hart.", "Our AI talks to a dead woman every night at 3:12.")).toBe("Her name was Lena Hart.");
    expect(captionAfterOpener("Our AI talks to a dead woman.", "Our AI talks to a dead woman.")).toBe(""); // nothing left: no caption box
    expect(captionAfterOpener("Something else.", "Our AI talks.")).toBe("Something else.");
    expect(captionAfterOpener("Anything.", undefined)).toBe("Anything.");
  });
});
