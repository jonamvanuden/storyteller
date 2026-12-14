import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DeepInfra, describePromptRequest } from "../src/providers/deepinfra.js";
import { loadConfig } from "../src/config.js";
import { evaluateHook, panelDecision } from "../src/directors/continuity-supervisor.js";

describe("prompt logging", () => {
  it("preserves complete text but excludes image payloads and credential fields", () => {
    const body = JSON.stringify({ model: "model", api_key: "SECRET", messages: [
      { role: "system", content: "Judge all details." },
      { role: "user", content: [{ type: "text", text: "Reference Mia" }, { type: "image_url", image_url: { url: "data:image/png;base64,PRIVATEBYTES" } }] },
    ] });
    const text = describePromptRequest(body);
    expect(text).toContain("Judge all details.");
    expect(text).toContain("Reference Mia");
    expect(text).not.toContain("PRIVATEBYTES");
    expect(text).not.toContain("SECRET");
    const form = new FormData();
    form.append("prompt", "Draw the shadow at the window.");
    form.append("image", new Blob(["PRIVATEBYTES"], { type: "image/png" }), "ref.png");
    expect(describePromptRequest(form)).toContain("Draw the shadow at the window.");
    expect(describePromptRequest(form)).toContain('"bytes": 12');
    expect(describePromptRequest(form)).not.toContain("PRIVATEBYTES");
  });

  it("logs director and vision request and full response under matching call IDs", async () => {
    const log: string[] = [];
    const answer = JSON.stringify({ notes: "Complete review: " + "specific detail ".repeat(30) });
    const di = new DeepInfra(loadConfig({ apiKey: "secret-test-key" }), async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), { status: 200 }));
    di.onNote = (s) => log.push(s);
    await di.chatJSON("Direct the scene.", "Original script.", z.object({ notes: z.string() }), { label: "storyboard" });
    await di.visionJSON("Review precisely.", ["Scene description.", { label: "Candidate", image: Buffer.from("PRIVATEIMAGE") }], z.object({ notes: z.string() }), { label: "art check shot_001" });
    const all = log.join("\n");
    expect(all).toContain("[CALL #0001 storyboard · HTTP attempt 1/4] REQUEST");
    expect(all).toContain("[CALL #0001 storyboard] MODEL RESPONSE\n" + answer);
    expect(all).toContain("[CALL #0002 art check shot_001 · HTTP attempt 1/2] REQUEST");
    expect(all).toContain("[CALL #0002 art check shot_001] MODEL RESPONSE\n" + answer);
    expect(all).toContain("Review precisely.");
    expect(all).toContain("Candidate");
    expect(all).not.toContain("secret-test-key");
    expect(all).not.toContain(Buffer.from("PRIVATEIMAGE").toString("base64"));
  });

  it("explains actual failed gates even if overall score is high", () => {
    const review = evaluateHook({
      score: 9, issues: [], notes: "Full explanation", fix: "Show the detached shadow.", redraw: "A new scene",
      criteria: { identity: 9, content: 8, style: 9, anatomy: 9, composition: 9, storytelling: 9 },
      hookCriteria: { premise: 9, evidence: 6, distinctiveness: 9, emotionalImpact: 8, curiosity: 8, thumbnail: 8 },
      visibleEvidence: "Only a room.", genericPremise: false, missingPremiseEvidence: true,
    });
    const message = panelDecision(review, 8);
    expect(message).toContain("REJECTED");
    expect(message).toContain("overall=9/10 (min 8) PASS");
    expect(message).toContain("content=8/10 (min 9) FAIL");
    expect(message).toContain("evidence=6/10 (min 9) FAIL");
    expect(message).toContain("Full explanation");
    expect(message).toContain("Show the detached shadow.");
  });
});
