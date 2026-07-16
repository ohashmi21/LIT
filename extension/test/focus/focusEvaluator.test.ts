import { describe, expect, it } from "vitest";

import { evaluateFocus } from "../../src/focus/focusEvaluator";
import { expandGoal } from "../../src/focus/goalExpansion";
import { startSession } from "../../src/core/session";
import { DEFAULT_AI_SETTINGS, type PageContext } from "../../src/core/types";

async function kafkaState() {
  const expansion = await expandGoal("Study Kafka");
  return startSession("Study Kafka", 60, 0, expansion);
}

const noRemote = async () => null;

describe("evaluateFocus appeals (local-only)", () => {
  it("honors an appeal whose reason shares a token with the goal", async () => {
    const state = await kafkaState();
    const ctx: PageContext = {
      url: "https://example.com/systems-design-notes",
      title: "Some notes about backends",
      headings: [],
      summary: "General notes.",
    };

    const verdict = await evaluateFocus({
      intent: "Study Kafka",
      session: state.session,
      ctx,
      settings: DEFAULT_AI_SETTINGS,
      timeRemainingMs: 30 * 60_000,
      appealReason: "This explains message brokers I need for my Kafka study.",
      modelCaller: noRemote,
    });

    expect(["allow", "tangential"]).toContain(verdict.verdict);
  });

  it("denies an appeal whose reason shares no token with the goal", async () => {
    const state = await kafkaState();
    const ctx: PageContext = {
      url: "https://example.com/systems-design-notes",
      title: "Some notes about backends",
      headings: [],
      summary: "General notes.",
    };

    const verdict = await evaluateFocus({
      intent: "Study Kafka",
      session: state.session,
      ctx,
      settings: DEFAULT_AI_SETTINGS,
      timeRemainingMs: 30 * 60_000,
      // Plausible-sounding but never connects back to the goal ("kafka").
      appealReason: "I really want to read these general notes for fun.",
      modelCaller: noRemote,
    });

    expect(verdict.verdict).not.toBe("allow");
    expect(verdict.verdict).not.toBe("tangential");
  });

  it("still denies an appeal when the page has negative distraction terms", async () => {
    const state = await kafkaState();
    const ctx: PageContext = {
      url: "https://example.com/funny",
      title: "Kafka meme compilation",
      headings: [],
      summary: "",
    };

    const verdict = await evaluateFocus({
      intent: "Study Kafka",
      session: state.session,
      ctx,
      settings: DEFAULT_AI_SETTINGS,
      timeRemainingMs: 30 * 60_000,
      appealReason: "I promise this Kafka page is relevant to my studies.",
      modelCaller: noRemote,
    });

    expect(verdict.verdict).not.toBe("allow");
    expect(verdict.verdict).not.toBe("tangential");
  });

  it("ignores an empty/trivial appeal reason", async () => {
    const state = await kafkaState();
    const ctx: PageContext = {
      url: "https://example.com/unrelated",
      title: "Qiyana montage",
      headings: [],
      summary: "",
    };

    const verdict = await evaluateFocus({
      intent: "Study Kafka",
      session: state.session,
      ctx,
      settings: DEFAULT_AI_SETTINGS,
      timeRemainingMs: 30 * 60_000,
      appealReason: "no",
      modelCaller: noRemote,
    });

    expect(verdict.verdict).toBe("block");
  });

  it("chains: a learned primary term lets its own topic be appealed later", async () => {
    // Simulate the pytorch -> python chain: after learning "python", an appeal
    // that connects a new page to "python" is honored even without mentioning
    // the original goal.
    const state = startSession("learn pytorch", 60, 0, await expandGoal("learn pytorch"));
    const learned = { ...state.session!, primaryTerms: [...state.session!.primaryTerms, "python"] };

    const ctx: PageContext = {
      url: "https://example.com/pandas",
      title: "Pandas data frames",
      headings: [],
      summary: "Working with tabular data.",
    };

    const verdict = await evaluateFocus({
      intent: "learn pytorch",
      session: learned,
      ctx,
      settings: DEFAULT_AI_SETTINGS,
      timeRemainingMs: 30 * 60_000,
      appealReason: "Pandas is used together with python in my workflow.",
      modelCaller: noRemote,
    });

    expect(["allow", "tangential"]).toContain(verdict.verdict);
  });
});
