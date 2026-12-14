import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ART_STYLES } from "../src/styles.js";
import { filmStyleContract, styleClause, panelPrompt, masterPortraitPrompt, locationPrompt } from "../src/prompts.js";
import { evaluatePanel } from "../src/directors/continuity-supervisor.js";
import { StyleSchema, ShotSchema } from "../src/types.js";

const specs = [
  ["manga", "soft expressive lines", "soft cel shading with gentle gradients"],
  ["stick", "thick marker lines", "no shading"],
  ["comic", "bold graphic outlines", "flat colours"],
  ["anime", "clean anime linework", "two-tone cel shading"],
  ["storybook", "gentle pencil outlines", "soft watercolour washes"],
  ["noir", "black ink", "stark solid shadows"],
  ["pixel", "square pixel outlines", "limited palette dithering"],
  ["custom", "no drawn outlines", "photorealistic 3D clay figures"],
] as const;

describe("film-specific style contract", () => {
  for (const [id, lineWork, shading] of specs) {
    it("uses the identical visual specification for generation and review: " + id, () => {
      const preset = ART_STYLES[id]!;
      const style = StyleSchema.parse({
        artStyle: id, name: "Test " + id, colorMode: preset.colorModes.includes("color") ? "color" : "monochrome",
        promptPrefix: preset.lead || "claymation", lineWork, shading, lighting: "soft light", avoid: "watermark",
      });
      const spec = styleClause(style);
      const contract = filmStyleContract(style);
      const shot = ShotSchema.parse({ id: "shot_001", visual: "A girl waves at a window", effects: ["flashback"] });
      const character = { id: "mia", name: "Mia", appearance: "brown hair", outfit: "dress" } as Parameters<typeof masterPortraitPrompt>[1];
      const location = { id: "room", name: "Bedroom", description: "small bedroom" } as Parameters<typeof locationPrompt>[1];
      expect(contract).toContain(preset.label);
      expect(contract).toContain(spec);
      expect(contract).toContain(shading);
      expect(masterPortraitPrompt(style, character)).toContain(spec);
      expect(locationPrompt(style, location)).toContain(spec);
      const panel = panelPrompt(style, shot, [], undefined, "style-ref");
      expect(panel).toContain(spec);
      expect(panel).not.toContain("lighter screentones");
      expect(panel).not.toContain("inking, screentones");
      if (id === "manga") expect(contract).toContain("Do not require screentones");
      if (id === "custom") expect(contract).toContain("Photography, 3D, clay");
      if (id === "stick") expect(panel).not.toContain("monochrome ink");
    });
  }

  it("uses the contract in both vision reviewers and the hook director", () => {
    for (const file of ["reference-check", "continuity-supervisor", "hook-director"]) {
      const code = readFileSync(new URL("../src/directors/" + file + ".ts", import.meta.url), "utf8");
      expect(code).toContain("filmStyleContract(style)");
      expect(code).not.toContain("REQUIRED ART STYLE: \${getArtStyle");
    }
  });

  it("still rejects actual style defects and malformed forms", () => {
    const criteria = { identity: 9, content: 9, style: 9, anatomy: 9, composition: 9, storytelling: 9 };
    const raw = { score: 9, issues: [], notes: "", fix: "", redraw: "", criteria };
    expect(evaluatePanel(raw).pass).toBe(true);
    expect(evaluatePanel({ ...raw, issues: ["style_mismatch"] }).pass).toBe(false);
    expect(evaluatePanel({ ...raw, criteria: { ...criteria, style: 8 } }).pass).toBe(false);
    expect(evaluatePanel({ ...raw, issues: ["anatomy"] }).pass).toBe(false);
  });
});
