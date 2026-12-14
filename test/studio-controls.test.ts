import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/web/ui.html", import.meta.url), "utf8");
const js = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
const start = js.indexOf("function statusCard(");
const end = js.indexOf("function downstream(", start);
// Execute the actual browser functions, without network startup or a DOM.
const { controls, statusCard } = new Function(
  "LABEL", "esc", js.slice(start, end) + "\nreturn { controls, statusCard };",
)({ analyze: "analyze", panels: "panels", render: "render" }, String);
const shot = { id: "shot_001" };
const fixture = (done: boolean[], patch = {}) => ({
  stages: ["analyze", "panels", "render"].map((stage, i) => ({ stage, done: done[i] })),
  job: { running: false },
  settings: {},
  qaEnabled: true,
  storyboard: { shots: [shot] },
  qa: {},
  ...patch,
});

describe("Studio project controls", () => {
  it("parses the complete inline browser script", () => {
    expect(() => new Function(js)).not.toThrow();
  });
  it("opens new and partially completed projects without a ReferenceError", () => {
    const fresh = fixture([false, false, false]);
    const paused = fixture([true, false, false]);
    expect(controls(fresh)).toContain("Direct ▶");
    expect(statusCard(fresh, "analyze")).toContain("Ready to direct");
    expect(controls(paused)).toContain("Continue ▶");
    expect(statusCard(paused, "panels")).toContain("Paused before panels");
  });
  it("offers recheck for completed legacy or rejected QA reports", () => {
    const legacy = fixture([true, true, true]);
    expect(controls(legacy)).toContain("Recheck & repair panels ▶");
    expect(statusCard(legacy, "render")).toContain("Film ready");
    const rejected = fixture([true, true, true], { qa: { shot_001: { version: 3, passed: false } } });
    expect(controls(rejected)).toContain("Recheck & repair panels ▶");
  });
  it("leaves accepted and QA-disabled films complete, including server defaults", () => {
    const passed = fixture([true, true, true], { qa: { shot_001: { version: 3, passed: true } } });
    const disabled = fixture([true, true, true], { qaEnabled: false });
    expect(controls(passed)).toContain("✓ Complete");
    expect(controls(disabled)).toContain("✓ Complete");
    expect(controls(disabled)).not.toContain("Recheck & repair panels");
  });
  it("disables recheck during a running job", () => {
    const running = fixture([true, true, true], { job: { running: true } });
    expect(controls(running)).toMatch(/class="btn primary" disabled/);
  });
});
