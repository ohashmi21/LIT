import { describe, expect, it } from "vitest";

import {
  buildPrompt,
  extractInteractionText,
  parseModelVerdict,
  shouldEscalate,
} from "../../src/ai/modelAdapter";
import type { FocusVerdict, PageContext } from "../../src/core/types";

describe("parseModelVerdict", () => {
  it("extracts valid JSON from a fenced model response", () => {
    const parsed = parseModelVerdict(`Here is the result:
\`\`\`json
{"verdict":"tangential","confidence":0.72,"reason":"This supports the SQL task.","suggestedAction":"continue"}
\`\`\``);

    expect(parsed).toMatchObject({
      verdict: "tangential",
      confidence: 0.72,
      source: "remote_model",
    });
  });

  it("rejects invalid verdict shapes", () => {
    expect(parseModelVerdict('{"verdict":"maybe","confidence":0.8}')).toBeNull();
  });
});

describe("extractInteractionText (Gemini Interactions API)", () => {
  it("returns the trailing model_output step's text", () => {
    const response = {
      id: "int_123",
      steps: [
        { type: "user_input", content: [{ type: "text", text: "classify this" }] },
        { type: "thought", summary: "considering" },
        {
          type: "model_output",
          content: [
            { type: "text", text: '{"verdict":"block","confidence":0.9,"reason":"off topic","suggestedAction":"return_to_last_focused_tab"}' },
          ],
        },
      ],
    };

    const text = extractInteractionText(response);
    expect(parseModelVerdict(text)).toMatchObject({
      verdict: "block",
      source: "remote_model",
    });
  });

  it("returns empty string when there is no usable output", () => {
    expect(extractInteractionText({})).toBe("");
    expect(extractInteractionText({ steps: [] })).toBe("");
  });
});

describe("remote prompt and escalation", () => {
  it("keeps remote prompts bounded", () => {
    const ctx: PageContext = {
      url: "https://example.com",
      title: "A".repeat(500),
      headings: ["H".repeat(500)],
      summary: "S".repeat(2000),
    };

    const prompt = buildPrompt("learn SQL joins", ctx, 10 * 60_000);

    expect(prompt).toContain("Focus goal: learn SQL joins");
    expect(prompt).toContain("untrusted");
    expect(prompt.length).toBeLessThan(1800);
  });

  it("escalates uncertain or low-confidence local results only", () => {
    const verdict: FocusVerdict = {
      verdict: "uncertain",
      confidence: 0.4,
      reason: "Not sure.",
      suggestedAction: "ask_user",
      source: "local_classifier",
    };

    expect(shouldEscalate(verdict)).toBe(true);
    expect(shouldEscalate({ ...verdict, verdict: "allow", confidence: 0.9 })).toBe(false);
  });
});
